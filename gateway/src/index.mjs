import { dataPaths, readSecret } from "./storage.mjs";
import { createGateway } from "./app.mjs";

const paths = dataPaths();
const publicUrl = process.env.PUBLIC_URL;
if (!publicUrl) throw new Error("Set PUBLIC_URL in the server environment");
const password = readSecret(paths.password, "OAuth approval password");
const upstreamToken = readSecret(paths.bearer, "MailBridge upstream token");
const { app, provider, downloads } = createGateway({
  publicUrl,
  upstreamUrl: process.env.UPSTREAM_URL || "http://127.0.0.1:18760",
  database: paths.database,
  downloadRoot: paths.attachmentFiles,
  downloadDirectory: paths.attachmentLinks,
  password,
  upstreamToken,
});
const server = app.listen(Number(process.env.PORT || 4204), "127.0.0.1", () => console.log("MailBridge MCP OAuth gateway ready"));
const shutdown = () => server.close(() => { downloads.close(); provider.close(); process.exit(0); });
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
