import worker from "./src/index.js";

try {
  await worker.scheduled(null, process.env);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
