import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./app/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}", "./lib/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        ink: "#0b1220",
        panel: "#111a2e",
        panel2: "#16223c",
        line: "#243355",
        accent: "#38bdf8",
      },
      fontFamily: {
        sans: [
          "system-ui",
          "-apple-system",
          "'Segoe UI'",
          "'Noto Sans TC'",
          "'PingFang TC'",
          "'Microsoft JhengHei'",
          "sans-serif",
        ],
      },
    },
  },
  plugins: [],
};

export default config;
