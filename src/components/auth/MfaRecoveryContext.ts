import { createContext } from "react";
// Only the server status RPC sets this after an out-of-session operator rollback.
export const MfaRecoveryContext = createContext(false);
