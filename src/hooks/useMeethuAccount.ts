import { useCallback, useEffect, useState } from "react";

// Lets the readiness line know a company account covers Soniox with no saved key.
export const ACCOUNT_STORAGE_KEY = "meethuAccount";

export function useMeethuAccount() {
  const [account, setAccount] = useState<{ available: boolean; email: string } | null>(null);
  const refresh = useCallback(() => {
    void window.electronAPI?.meethuAccountStatus?.().then((s) => setAccount(s ?? null));
  }, []);
  useEffect(refresh, [refresh]);
  return { account, refresh };
}
