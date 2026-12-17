import { z } from "zod";

export const warehousePageFields = {
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(10000000).default(0),
  search: z.string().trim().max(80).default(""),
};
