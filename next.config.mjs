/** @type {import('next').NextConfig} */
import { withSentryConfig } from '@sentry/nextjs/config'

const nextConfig = {
  async headers() {
    const securityHeaders = [
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      { key: "X-Frame-Options", value: "SAMEORIGIN" },
      { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
    ]

    return [
      { source: "/:path*", headers: securityHeaders },
      ...["/api/admin/:path*", "/api/feedback", "/admin"].map(source => ({
        source,
        headers: [{ key: "Cache-Control", value: "private, no-store" }],
      })),
    ]
  },
  typescript: {
    ignoreBuildErrors: true,
  },
  images: {
    unoptimized: true,
  },
  allowedDevOrigins: [
    "run-agent-6a5609cb9bd0b55fe2fee544-mrvfqnrd.remote-agent.svc.cluster.local",
  ],
}

export default withSentryConfig(nextConfig, {
  org: 'huo-sai',
  project: 'racecalendar',
  silent: !process.env.CI,
  disableLogger: true,
  sourcemaps: { disable: true },
})
