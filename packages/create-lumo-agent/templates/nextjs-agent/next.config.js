/** @type {import('next').NextConfig} */
module.exports = {
  reactStrictMode: true,
  // No other site may show this app in a frame and lead a person to click a
  // button in it.
  headers: async () => [
    {
      source: '/:path*',
      headers: [
        { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'same-origin' },
      ],
    },
  ],
};
