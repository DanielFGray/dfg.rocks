import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { Csrf, Session } from "./guards.js";
import { Schema as S } from "effect";
import {
  MyBill,
  MyBillDetailResponse,
  MyPayment,
  MyPaymentDetail,
  MyBillsOverview,
  Credit,
} from "../schemas.js";
import { params } from "./fields.js";

export const myBillsGroup = HttpApiGroup.make("myBills")
  .add(
    HttpApiEndpoint.get("overview", "/", {
      success: MyBillsOverview,
    }),
  )
  .add(
    HttpApiEndpoint.get("bills", "/bills", {
      success: S.Array(MyBill),
    }),
  )
  .add(
    HttpApiEndpoint.get("billDetail", "/bills/:id", {
      params: params("id"),
      success: MyBillDetailResponse,
    }),
  )
  .add(
    HttpApiEndpoint.post("payBill", "/bills/:id/checkout", {
      params: params("id"),
      payload: S.Struct({ amount_cents: S.Int }),
      success: S.Struct({ url: S.String }),
    }).middleware(Csrf),
  )
  .add(
    HttpApiEndpoint.get("payments", "/payments", {
      success: S.Array(MyPayment),
    }),
  )
  .add(
    HttpApiEndpoint.get("paymentDetail", "/payments/:id", {
      params: params("id"),
      success: MyPaymentDetail,
    }),
  )
  .add(
    HttpApiEndpoint.get("credits", "/credits", {
      success: S.Array(Credit),
    }),
  )
  .add(
    HttpApiEndpoint.get("billPdf", "/bills/:id/pdf", {
      params: params("id"),
    }),
  )
  .add(
    HttpApiEndpoint.get("paymentReceipt", "/payments/:id/receipt", {
      params: params("id"),
    }),
  )
  .middleware(Session)
  .prefix("/api/my-bills");
