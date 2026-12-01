/// <reference types="vite/client" />
interface ImportMetaEnv {
  /** Worker origin, e.g. https://crimbo-hunt.example.workers.dev (no /api). Unset = mock mode. */
  readonly VITE_API_BASE?: string;
  /** Full player page URL on Tiiny Host. Defaults to index.html beside host.html. */
  readonly VITE_PLAYER_URL?: string;
}
interface ImportMeta { readonly env: ImportMetaEnv }
