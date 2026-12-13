import { z } from 'zod';

// T-290: route params are checked here (validateRequest covers body and cookies only).
export const ticketIdSchema = z.string().uuid();
