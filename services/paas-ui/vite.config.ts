import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig(({ mode }) => ({
	define: { "import.meta.env.VITE_BUILD_SHA": JSON.stringify(process.env["BUILD_SHA"] || "unknown") },
	plugins: [react()],
	build:
		mode === "authentication"
			? {
					assetsDir: "auth-assets",
					emptyOutDir: false,
					copyPublicDir: false,
					rollupOptions: { input: "login.html" },
				}
			: { rollupOptions: { input: "index.html" } },
}));
