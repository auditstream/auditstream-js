import { defineConfig, type PrismaConfigInternal } from "prisma/config";

const config: PrismaConfigInternal = defineConfig({
  schema: "schema.prisma",
  datasource: { url: "postgresql://localhost:5432/unused" },
});

export default config;
