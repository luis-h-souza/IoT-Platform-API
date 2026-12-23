import "dotenv/config";
import { defineConfig } from "prisma/config";
import { env } from "./src/config/env.js";

const databaseUrl =
  env.NODE_ENV === "test" ? env.TEST_DATABASE_URL : env.DIRECT_URL;

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  ...(databaseUrl
    ? {
        datasource: {
          url: databaseUrl,
        },
      }
    : {}),
});
