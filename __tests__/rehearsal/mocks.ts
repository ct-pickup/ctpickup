import { vi } from "vitest";

// Plumbing that is not tournament logic: error reporting, Next's page cache, and the admin sync / surface health bookkeeping tables.
vi.mock("@sentry/nextjs", () => ({ captureException: () => undefined, captureMessage: () => undefined }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, revalidateTag: () => undefined }));
vi.mock("@/lib/admin/sync/enqueueRevalidate", () => ({ enqueueRevalidateAndRun: async () => undefined }));
vi.mock("@/lib/admin/surfaceHealth", () => ({ recordTournamentActivationChange: async () => undefined }));
