import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  resolve: { alias: {
    "panel-type.css": fileURLToPath(new URL(existsSync(new URL("./src/assets/fonts/Digikala-variable.woff2", import.meta.url))
      ? "./src/styles/panel-type.css" : "./src/styles/fonts.css", import.meta.url)),
  } },
  server: {
    port: 5173,
    // در توسعه، API روی ۳۰۰۰ است. Proxy یعنی مرورگر همه‌چیز را هم‌مبدأ
    // می‌بیند و کوکی نشستِ SameSite=Strict بدون تنظیم اضافه کار می‌کند.
    proxy: { "/api": { target: "http://127.0.0.1:3000", changeOrigin: false, rewrite: (p) => p.replace(/^\/api/, "") } },
  },
  build: {
    target: "es2022",
    // موتورهای هدف CSS صریح‌اند تا minifier ویژگی استاندارد شیشه را حذف نکند.
    cssTarget: ["chrome111", "safari16.4"],
    sourcemap: false,
    // ⚠️ Polyfill مربوط به modulepreload یک <script> **درون‌خطی** در
    // index.html تزریق می‌کند. CSP تولیدی `unsafe-inline` ندارد، پس آن
    // اسکریپت بی‌صدا اجرا نمی‌شود. مرورگرهای هدف (es2022) خودشان
    // modulepreload را دارند و Polyfill لازم نیست.
    modulePreload: { polyfill: false },
  },
});
