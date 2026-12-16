import { Request, Response } from "express";
import { OrderService } from "../services/order.service";
import { asyncHandler } from "../utils/asyncHandler";
import { AppError } from "../utils/AppError";
import { OrderStatus } from "../models/enums";
import { PaymentMethod, PaymentStatus, UserRole } from "../models/enums";
import { toUrlPath } from "../middlewares/upload.middleware";
import { AppDataSource } from "../config/data-source";
import { Order } from "../models/Order";
import { User } from "../models/User";
import config from "../config";
import { computeOrderTotal } from "../utils/pricing";

function getQueryString(req: Request, key: string): string | undefined {
  const val = req.query[key];
  if (Array.isArray(val)) return val[0] as string | undefined;
  if (typeof val === "string") return val;
  return undefined;
}

function getQueryNumber(req: Request, key: string, defaultVal: number): number {
  const val = getQueryString(req, key);
  return val ? Number(val) : defaultVal;
}

// Helper to get proof image URL from uploaded file or body URL
function getProofImageUrl(req: Request): string | null {
  // Check uploaded file (fieldname "proofImage" or "proofImageUrl")
  const files = (req as any).files;
  if (files && Array.isArray(files)) {
    const proofFile = files.find((f: any) => f.fieldname === "proofImage" || f.fieldname === "proofImageUrl");
    if (proofFile) {
      return toUrlPath(proofFile.path);
    }
  }
  // Fallback to body URL
  return req.body.proofImageUrl || null;
}

export const createOrder = asyncHandler(async (req: Request, res: Response) => {
  // NOTE: no totalAmount here — the client-sent total is ignored on purpose.
  // The backend recomputes subtotal + shipping fee (single source of truth).
  const {
    customerName,
    email,
    phone,
    address,
    city,
    items,
    notes,
    // Optional payment fields - if provided, order will be created with payment submitted
    paymentMethod,
    senderName,
    senderAccount,
    senderNumber,
    paymentAmount,
    paymentNotes,
  } = req.body;

  // Get proof image from uploaded file or body URL
  const proofImageUrl = getProofImageUrl(req);

  // Multipart FormData (used by checkout for the receipt image) delivers
  // items/amounts as strings — normalize before validating.
  let itemsParsed: any = items;
  if (typeof itemsParsed === "string") {
    try {
      itemsParsed = JSON.parse(itemsParsed);
    } catch {
      throw new AppError("Invalid items format", 400);
    }
  }
  const paymentTotal = typeof paymentAmount === "string" ? Number(paymentAmount) : paymentAmount;

  // Signed-in customers must order with their account email — never a body override.
  const accountEmail = req.user?.role === UserRole.USER ? req.user.email : undefined;
  const orderEmail = accountEmail ?? email;

  if (!customerName || !orderEmail || !phone || !address || !itemsParsed) {
    throw new AppError("Missing required fields: customerName, email, phone, address, items", 400);
  }

  if (!Array.isArray(itemsParsed) || itemsParsed.length === 0) {
    throw new AppError("Order must have at least one item", 400);
  }

  const mappedItems = itemsParsed.map((item: any) => ({
    productId: item.productId,
    productName: item.productName || item.name,
    unitPrice: item.unitPrice || item.price,
    colorId: item.colorId,
    size: item.size,
    quantity: item.quantity || item.qty || 1,
  }));

  // Backend-computed total — never trusts the frontend value.
  const total = computeOrderTotal(mappedItems, config.shippingFee);
  if (!Number.isFinite(total) || total <= 0) {
    throw new AppError("Invalid order total", 400);
  }

  // If any payment field is provided, validate all required payment fields
  const hasPaymentFields = Boolean(paymentMethod || proofImageUrl || paymentTotal);
  if (hasPaymentFields) {
    if (!paymentMethod || !proofImageUrl || !paymentTotal) {
      throw new AppError("Missing required payment fields: paymentMethod, proofImageUrl, paymentAmount", 400);
    }
    if (!Object.values(PaymentMethod).includes(paymentMethod)) {
      throw new AppError("Invalid payment method", 400);
    }
  }

  // Link to the signed-in account when present (optionalProtect populates
  // req.user; the JWT id arrives as a string at runtime — normalize it).
  // Guests keep userId undefined and order as guests.
  const rawUserId = Number(req.user?.id);
  const userId = Number.isInteger(rawUserId) && rawUserId > 0 ? rawUserId : undefined;

  const order = await OrderService.createOrder({
    customerName,
    email: orderEmail,
    phone,
    address,
    city,
    items: mappedItems,
    totalAmount: total,
    userId,
    notes,
    // Pass payment data if provided
    paymentData: hasPaymentFields ? {
      paymentMethod,
      senderName: senderName ?? null,
      senderAccount: senderAccount ?? null,
      senderNumber: senderNumber ?? null,
      proofImageUrl: proofImageUrl!,
      amount: paymentTotal,
      notes: paymentNotes,
    } : undefined,
  });

  res.status(201).json({
    success: true,
    message: hasPaymentFields
      ? "Order created with payment submitted successfully. Awaiting admin verification."
      : "Order created successfully. Please proceed to payment.",
    data: {
      order: {
        id: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        paymentStatus: order.paymentStatus,
        totalAmount: order.totalAmount,
        createdAt: order.createdAt,
      },
    },
    statusCode: 201,
  });
});

export const trackOrder = asyncHandler(async (req: Request, res: Response) => {
  const orderNumber = String(req.params.orderNumber);

  const order = await OrderService.getOrderByNumber(orderNumber);
  if (!order) {
    throw new AppError("Order not found", 404);
  }

  res.json({
    success: true,
    message: "Order retrieved successfully",
    data: formatOrderResponse(order),
    statusCode: 200,
  });
});

// Public: current shipping fee (EGP) — single source of truth for the storefront.
export const getShippingFee = (_req: Request, res: Response): void => {
  res.json({ success: true, message: "Operation completed successfully", data: { shippingFee: config.shippingFee }, statusCode: 200 });
};

export const getUserOrders = asyncHandler(async (req: Request, res: Response) => {
  const userId = Number(req.user!.id);
  const status = getQueryString(req, "status") as OrderStatus | undefined;
  const paymentStatus = getQueryString(req, "paymentStatus") as PaymentStatus | undefined;
  const page = getQueryNumber(req, "page", 1);
  const limit = getQueryNumber(req, "limit", 10);

  // Self-heal: orders placed while signed in before user-linking existed
  // (user_id NULL) are claimed by matching account email, so they show up here.
  try {
    const account = await AppDataSource.getRepository(User).findOne({ where: { id: userId } });
    if (account) {
      await AppDataSource.getRepository(Order)
        .createQueryBuilder()
        .update()
        .set({ userId })
        .where("user_id IS NULL AND email = :email", { email: account.email })
        .execute();
    }
  } catch {}

  const result = await OrderService.getUserOrders(userId, {
    status,
    paymentStatus,
    page,
    limit,
  });

  res.json({
    success: true,
    message: "Orders retrieved successfully",
    data: {
      orders: result.data.map(formatOrderResponse),
      pagination: {
        total: result.total,
        page: result.page,
        limit: result.limit,
        totalPages: result.totalPages,
      },
    },
    statusCode: 200,
  });
});

export const getUserOrderById = asyncHandler(async (req: Request, res: Response) => {
  const userId = Number(req.user!.id);
  const id = Number(req.params.id);

  const order = await OrderService.getOrderById(id);
  if (!order) {
    throw new AppError("Order not found", 404);
  }

  if (order.userId !== null && order.userId !== userId) {
    throw new AppError("Unauthorized", 403);
  }

  res.json({
    success: true,
    message: "Order retrieved successfully",
    data: formatOrderResponse(order),
    statusCode: 200,
  });
});

export const getAllOrders = asyncHandler(async (req: Request, res: Response) => {
  const status = getQueryString(req, "status") as OrderStatus | undefined;
  const paymentStatus = getQueryString(req, "paymentStatus") as PaymentStatus | undefined;
  const page = getQueryNumber(req, "page", 1);
  const limit = getQueryNumber(req, "limit", 20);
  const search = getQueryString(req, "search");

  const result = await OrderService.getAllOrders({
    status,
    paymentStatus,
    page,
    limit,
    search,
  });

  res.json({
    success: true,
    message: "Orders retrieved successfully",
    data: {
      orders: result.data.map(formatOrderResponse),
      pagination: {
        total: result.total,
        page: result.page,
        limit: result.limit,
        totalPages: result.totalPages,
      },
    },
    statusCode: 200,
  });
});

export const getOrderById = asyncHandler(async (req: Request, res: Response) => {
  const id = Number(req.params.id);

  const order = await OrderService.getOrderById(id);
  if (!order) {
    throw new AppError("Order not found", 404);
  }

  res.json({
    success: true,
    message: "Order retrieved successfully",
    data: formatOrderResponse(order),
    statusCode: 200,
  });
});

export const updateOrderStatus = asyncHandler(async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const { status, trackingNumber } = req.body;
  const adminId = Number(req.user!.id);

  if (!status || !Object.values(OrderStatus).includes(status)) {
    throw new AppError("Invalid status", 400);
  }

  const order = await OrderService.updateOrderStatus(
    id,
    status,
    adminId,
    trackingNumber
  );

  res.json({
    success: true,
    message: "Order status updated successfully",
    data: formatOrderResponse(order),
    statusCode: 200,
  });
});

export const verifyPayment = asyncHandler(async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const { action, rejectionReason } = req.body;
  const adminId = Number(req.user!.id);

  if (!action || !["verify", "reject"].includes(action)) {
    throw new AppError("Invalid action. Must be 'verify' or 'reject'", 400);
  }

  if (action === "reject" && !rejectionReason) {
    throw new AppError("Rejection reason is required when rejecting payment", 400);
  }

  const order = await OrderService.verifyPayment(id, adminId, action, rejectionReason);

  res.json({
    success: true,
    message: `Payment ${action}d successfully`,
    data: formatOrderResponse(order),
    statusCode: 200,
  });
});

export const updateOrderNotes = asyncHandler(async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const { notes } = req.body;

  const order = await OrderService.updateOrderNotes(id, notes);

  res.json({
    success: true,
    message: "Order notes updated successfully",
    data: formatOrderResponse(order),
    statusCode: 200,
  });
});

function formatOrderResponse(order: any) {
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    customerName: order.customerName,
    email: order.email,
    phone: order.phone,
    address: order.address,
    city: order.city,
    status: order.status,
    totalAmount: order.totalAmount,
    trackingNumber: order.trackingNumber,
    notes: order.notes,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    reviewedAt: order.reviewedAt,
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod,
    senderName: order.senderName,
    senderAccount: order.senderAccount,
    senderNumber: order.senderNumber,
    proofImageUrl: order.proofImageUrl,
    paymentAmount: order.paymentAmount,
    paymentNotes: order.paymentNotes,
    paymentSubmittedAt: order.paymentSubmittedAt,
    paymentVerifiedAt: order.paymentVerifiedAt,
    paymentVerifiedBy: order.paymentVerifiedBy,
    rejectionReason: order.rejectionReason,
    items: order.items?.map((item: any) => ({
      id: item.id,
      productId: item.productId,
      productName: item.productName,
      unitPrice: item.unitPrice,
      colorId: item.colorId ?? null,
      colorNameEn: item.color?.nameEn ?? null,
      colorNameAr: item.color?.nameAr ?? null,
      colorHex: item.color?.hexCode ?? null,
      size: item.size,
      quantity: item.quantity,
    })),
    user: order.user
      ? {
          id: order.user.id,
          name: order.user.name,
          email: order.user.email,
        }
      : null,
    reviewedByAdmin: order.reviewedByAdmin
      ? {
          id: order.reviewedByAdmin.id,
          name: order.reviewedByAdmin.name,
        }
      : null,
  };
}