import { createServerFn } from "@tanstack/react-start";
import { callApi } from "./inProcessCall.js";
import type { MeResponse } from "../../shared/api/auth.js";

export type AuthState = MeResponse;

// The same answer as GET /api/me, from the same handler.
export const getAuthUser = createServerFn({ method: "GET" }).handler((): Promise<AuthState> =>
  callApi((api) => api.auth.me()),
);
