import { z } from "zod";
export const requestId = z.string().uuid();
export const identifier = z.object({ id: z.string().uuid() });
