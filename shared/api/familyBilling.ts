import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { Session } from "./guards.js";
import { Schema as S } from "effect";
import {
  FamilyBill,
  FamilyBillDetailResponse,
  FamilyPayment,
  FamilyPaymentDetail,
  FamilyBillingOverview,
  Credit,
} from "../schemas.js";
import { params } from "./fields.js";

export const familyBillingGroup = HttpApiGroup.make("familyBilling")
  .add(
    HttpApiEndpoint.get("overview", "/billing", {
      success: FamilyBillingOverview,
    }),
  )
  .add(
    HttpApiEndpoint.get("bills", "/billing/bills", {
      success: S.Array(FamilyBill),
    }),
  )
  .add(
    HttpApiEndpoint.get("billDetail", "/billing/bills/:id", {
      params: params("id"),
      success: FamilyBillDetailResponse,
    }),
  )
  .add(
    HttpApiEndpoint.get("payments", "/billing/payments", {
      success: S.Array(FamilyPayment),
    }),
  )
  .add(
    HttpApiEndpoint.get("paymentDetail", "/billing/payments/:id", {
      params: params("id"),
      success: FamilyPaymentDetail,
    }),
  )
  .add(
    HttpApiEndpoint.get("credits", "/billing/credits", {
      success: S.Array(Credit),
    }),
  )
  .add(
    HttpApiEndpoint.get("billPdf", "/billing/bills/:id/pdf", {
      params: params("id"),
    }),
  )
  .add(
    HttpApiEndpoint.get("paymentReceipt", "/billing/payments/:id/receipt", {
      params: params("id"),
    }),
  )
  .middleware(Session)
  .prefix("/api/family");
