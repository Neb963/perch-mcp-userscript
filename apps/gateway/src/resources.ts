import {
  ResourceLibrary,
  ResourceError,
  type LibraryState,
} from "../../../packages/resource-library/src/index.js";
import { ApiError } from "./common.js";
import { SqlRecords } from "./sql.js";
import {
  NativeResourceLibrary,
  resourceLibraryIsNative,
} from "./resource-storage.js";

/** Read-only loader for retained historical Resource archives. Never seeds defaults or writes state. */
export async function loadLibrary(
  db: SqlRecords,
): Promise<ResourceLibrary | NativeResourceLibrary> {
  if (resourceLibraryIsNative(db)) return new NativeResourceLibrary(db);
  const saved = db.get<LibraryState | undefined>("library");
  if (saved === null)
    throw new ResourceError("INCOMPATIBLE_VERSION", "Invalid resource snapshot");
  if (saved === undefined)
    throw new ApiError("NOT_FOUND", "No historical Resource archive is stored.", 404);
  return new ResourceLibrary(saved);
}

/** Exposes only read-only archival export of pre-existing stored Resources. */
export async function resourceAdmin(
  request: Request,
  db: SqlRecords,
  reauthorize: () => void,
): Promise<Response> {
  try {
    const path = new URL(request.url).pathname;
    if (path !== "/api/v1/admin/resources/export" || request.method !== "GET")
      throw new ApiError("UPGRADE_REQUIRED", "The legacy Resource interface is retired.", 410);
    reauthorize();
    const library = await loadLibrary(db);
    reauthorize();
    return new Response(library.exportZip() as BodyInit, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": 'attachment; filename="perch-mcp-library.zip"',
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    if (error instanceof ResourceError)
      throw new ApiError(error.code, error.message, 409);
    throw error;
  }
}
