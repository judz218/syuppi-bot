import { processDiscord } from "./src/index.js";

try {
  await processDiscord(process.env);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
