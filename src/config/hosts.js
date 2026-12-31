// Addresses of Meethu's own website and auth server, in one place. There is no website yet:
// fill in WEBSITE_URL once there is one. While it is empty, the Terms and Privacy links stay
// hidden and calendar sign-in ends on a page the app serves itself.
// The auth and API servers come from VITE_AUTH_URL and VITE_MEETHU_API_URL.
export const WEBSITE_URL = "";

const page = (path) => (WEBSITE_URL ? `${WEBSITE_URL}${path}` : "");

export const TERMS_URL = page("/terms");
export const PRIVACY_URL = page("/privacy");
export const DESKTOP_CALLBACK_URL = page("/auth/desktop-callback");
export const RESET_PASSWORD_URL = page("/reset-password");

// For clients that need some address while no auth server is configured. Never resolves.
export const UNSET_AUTH_URL = "https://auth.invalid";
