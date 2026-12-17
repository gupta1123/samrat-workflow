import type { Metadata } from "next";
import Script from "next/script";

import "@fontsource/jetbrains-mono/latin-400.css";
import "@fontsource/jetbrains-mono/latin-500.css";
import "@fontsource/jetbrains-mono/latin-600.css";
import "@fontsource/poppins/latin-400.css";
import "@fontsource/poppins/latin-500.css";
import "@fontsource/poppins/latin-600.css";
import "@fontsource/poppins/latin-700.css";
import "@fontsource/poppins/latin-800.css";
import "./globals.css";
import { getDirectSupabasePublicUrl } from "@/lib/supabase/config";

export const metadata: Metadata = {
  title: "Samrat Group | Case Review",
  description:
    "Secure document intake, comparison, and mismatch review for Samrat Group cases.",
};

// Cloud builds embed the public Supabase URL and publishable key directly in
// the client bundle. Only self-hosted / loopback builds need the runtime script.
const NEEDS_RUNTIME_CONFIG_SCRIPT =
  !getDirectSupabasePublicUrl() ||
  !process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim() ||
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY.includes("placeholder");

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <head>
        {NEEDS_RUNTIME_CONFIG_SCRIPT && (
          <Script src="/api/runtime-config" strategy="beforeInteractive" />
        )}
      </head>
      <body className="antialiased">{children}</body>
    </html>
  );
}
