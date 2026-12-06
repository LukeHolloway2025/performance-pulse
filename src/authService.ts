import axios from "axios";
import { API_ROOT, ACADEMY_URL, ACADEMY_ISSUER } from "./apiConfig";

// Relative, so requests stay same-origin — see apiConfig.ts.
const WP_API_URL = API_ROOT;

//@ts-ignore
const jwtClaims = (token) => {
  try {
    return JSON.parse(atob(String(token).split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    return null;
  }
};

// True for a token issued by the Academy rather than WordPress.
//@ts-ignore
export const isAcademyToken = (token) => jwtClaims(token)?.iss === ACADEMY_ISSUER;

// A JWT with at least a minute left on it.
//@ts-ignore
const isStillGood = (token) => (jwtClaims(token)?.exp ?? 0) > Date.now() / 1000 + 60;

const authService = {
  //@ts-ignore
  login: async (username, password) => {
    // WordPress first, so everyone who has an account there keeps the session
    // the other dashboards on this site already understand. Then the Academy,
    // for people who exist only there.
    let data = null;
    try {
      const response = await axios.post(
        `${WP_API_URL}/wp-json/jwt-auth/v1/token`,
        {
          username,
          password,
        },
      );
      data = response.data;
    } catch {
      data = null;
    }
    if (!data?.token) {
      let academyMessage = "";
      try {
        const response = await axios.post(`${ACADEMY_URL}/api/identity/token`, {
          username,
          password,
        });
        data = response.data;
      } catch (err: any) {
        // The Academy explains itself when the password was right but the
        // account may not come in yet (no role or store chosen, for example).
        const body = err.response?.data;
        if (
          typeof body?.code === "string" &&
          body.code.startsWith("academy_") &&
          body.message &&
          !/password/i.test(body.code + " " + body.message)
        ) {
          academyMessage = body.message;
        }
      }
      if (!data?.token) {
        throw new Error(academyMessage || "Login failed. Please check your username and password.");
      }
    }
    localStorage.setItem("user", JSON.stringify(data));
    return data;
  },

  // Someone already signed in to the Academy arrives with a one-time code in
  // the address (#a2code=…), which is swapped here for a token. The code is
  // taken out of the address at once. A person who is already signed in keeps
  // the session they have. Called from main.tsx before anything renders.
  pickUpHandoff: async () => {
    const m = /[#&]a2code=([\w-]+)/.exec(window.location.hash);
    if (!m) return;
    window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    if (isStillGood(authService.getCurrentUser()?.token)) return;
    try {
      const response = await axios.post(
        `${ACADEMY_URL}/api/identity/exchange`,
        { code: m[1] },
        { timeout: 10000 },
      );
      if (response.data?.token) {
        sessionStorage.removeItem("userProfile");
        localStorage.setItem("user", JSON.stringify(response.data));
      }
    } catch {
      // Unreachable or expired: the sign-in form is shown as usual.
    }
  },

  logout: () => {
    localStorage.removeItem("user");
    sessionStorage.removeItem("userProfile");
  },

  getCurrentUser: () => {
    try {
      return JSON.parse(localStorage.getItem("user") || "null");
    } catch {
      return null;
    }
  },

  getUserProfile: async () => {
    const user = authService.getCurrentUser();
    if (!user?.token) {
      return null;
    }
    
    try {
      // An Academy token is answered by the Academy, in the same field names.
      const response = await axios.get(
        isAcademyToken(user.token)
          ? `${ACADEMY_URL}/api/identity/me`
          : `${WP_API_URL}/wp-json/wp/v2/users/me?context=edit`,
        {
          headers: {
            Authorization: `Bearer ${user.token}`,
          },
        }
      );
      
      const wpUser = response.data;
      
      const profile = {
        email: wpUser.email || user.user_email,
        display_name: wpUser.name || user.user_display_name,
        id: wpUser.id || user.id || user.user_id || 0,
        roles: wpUser.roles || [],
        store: wpUser.store_name || '' // Changed this line to grab the newly exposed field
      };
      
      sessionStorage.setItem("userProfile", JSON.stringify(profile));
      return profile;
      
    } catch (error) {
      console.error("Error fetching WP user profile:", error);
      return {
        email: user.user_email,
        display_name: user.user_display_name,
        id: user.id || 0,
        roles: [],
        store: ''
      };
    }
  }
};

export default authService;