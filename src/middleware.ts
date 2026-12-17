import type { NextRequest } from "next/server";

import { updateSession } from "@/lib/supabase/middleware";

export async function middleware(request: NextRequest) {
  const startedAt = performance.now();
  const response = await updateSession(request);
  const dur = Math.max(0, performance.now() - startedAt).toFixed(1);
  const existing = response.headers.get("Server-Timing");
  response.headers.set(
    "Server-Timing",
    existing ? `${existing}, mw;dur=${dur}` : `mw;dur=${dur}`,
  );
  return response;
}

export const config = {
  matcher: [
    "/((?!api|_next/static|_next/image|favicon.ico|pdfjs/pdf\\.worker\\.min\\.mjs$|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
