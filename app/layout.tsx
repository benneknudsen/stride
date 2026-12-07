import { Analytics } from "@vercel/analytics/react";
import { SpeedInsights } from "@vercel/speed-insights/next";
import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import { SessionProvider } from "@/components/providers/session-provider";
import { ThemeProvider } from "@/components/providers/theme-provider";
import { auth } from "@/lib/auth";
import { bricolage, instrumentSans, instrumentSerif, splineMono } from "@/lib/fonts";
import "./globals.css";

// Absolute URLs for og:image/twitter:image resolve against metadataBase.
// VERCEL_PROJECT_PRODUCTION_URL is bare (no protocol) and set in every Vercel
// environment; the localhost fallback matches `npm run dev` (port 6969).
const siteUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL
  ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
  : "http://localhost:6969";

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: "Stride — Running Coach",
  description: "Visualize your running data and follow a plan built from it",
  icons: {
    icon: [
      { url: "/app-icon.svg", type: "image/svg+xml" },
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    shortcut: "/app-icon.svg",
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
  // The card image itself comes from app/opengraph-image.tsx — Next wires it
  // into og:image and twitter:image automatically.
  openGraph: {
    type: "website",
    siteName: "Stride",
    locale: "da_DK",
    url: "/",
    title: "Stride — Running Coach",
    description: "Al din løbedata. Én coach, der forstår den.",
  },
  twitter: {
    card: "summary_large_image",
    title: "Stride — Running Coach",
    description: "Al din løbedata. Én coach, der forstår den.",
  },
};

// viewport-fit=cover lets the Cobalt Glass mobile shell read the iOS safe-area
// insets (env(safe-area-inset-*)) so the topbar clears the status bar and the
// floating tab bar clears the home indicator.
// interactiveWidget=resizes-content tells Android Chrome to resize the layout
// viewport when the keyboard opens, so `dvh` and fixed elements settle above it
// (issue #226). iOS Safari ignores it — there the visualViewport hook is the fix.
export const viewport: Viewport = {
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
};

/**
 * Next.js stamps its own scripts with the CSP nonce automatically, but next-themes'
 * anti-FOUC script is hand-rolled inline HTML, so it has to be handed the nonce
 * explicitly or `'strict-dynamic'` blocks it (issue #89). `proxy.ts` puts the nonce
 * on the request as `x-nonce`.
 *
 * Reading `headers()` opts every route out of static prerendering — which the nonce
 * requires anyway: prerendered HTML is built once, so it could not carry a
 * per-request nonce and all of its scripts would be blocked.
 */
export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  const session = await auth();

  return (
    <html
      lang="da"
      suppressHydrationWarning
      className={`${bricolage.variable} ${instrumentSans.variable} ${instrumentSerif.variable} ${splineMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col bg-gradient-to-br from-bg to-bg-2">
        <ThemeProvider nonce={nonce}>
          <SessionProvider session={session}>{children}</SessionProvider>
        </ThemeProvider>
        <Analytics />
        <SpeedInsights />
      </body>
    </html>
  );
}
