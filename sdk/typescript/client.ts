export class HiroAppClient {
  static readonly operationContracts = {"/api/auth/token":{"post":{"summary":"POST /api/auth/token","x-strata-middleware":["csrf","identity"],"responses":{"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/user":{"get":{"summary":"GET /api/user","security":[{"bearerAuth":[]}],"x-strata-middleware":["csrf","authenticated"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}},"head":{"summary":"HEAD /api/user","security":[{"bearerAuth":[]}],"x-strata-middleware":["csrf","authenticated"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/confirm-password":{"post":{"summary":"POST /api/v1/auth/confirm-password","security":[{"bearerAuth":[]}],"x-strata-middleware":["csrf","authenticated","verified","identity"],"responses":{"401":{"description":"Unauthorized"},"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/credentials":{"post":{"summary":"POST /api/v1/auth/credentials","security":[{"bearerAuth":[]}],"x-strata-middleware":["csrf","authenticated","identity"],"responses":{"401":{"description":"Unauthorized"},"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/forgot-password":{"post":{"summary":"POST /api/v1/auth/forgot-password","x-strata-middleware":["csrf","identity"],"responses":{"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/login":{"post":{"summary":"POST /api/v1/auth/login","x-strata-middleware":["csrf","identity"],"responses":{"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/logout":{"post":{"summary":"POST /api/v1/auth/logout","x-strata-middleware":["csrf","identity"],"responses":{"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/me":{"get":{"summary":"GET /api/v1/auth/me","security":[{"bearerAuth":[]}],"x-strata-middleware":["csrf","authenticated","identity"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}},"head":{"summary":"HEAD /api/v1/auth/me","security":[{"bearerAuth":[]}],"x-strata-middleware":["csrf","authenticated","identity"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/mfa":{"get":{"summary":"GET /api/v1/auth/mfa","security":[{"bearerAuth":[]}],"x-strata-middleware":["csrf","authenticated","verified","identity"],"responses":{"401":{"description":"Unauthorized"},"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}},"post":{"summary":"POST /api/v1/auth/mfa","security":[{"bearerAuth":[]}],"x-strata-middleware":["csrf","authenticated","verified","password-confirm","identity"],"responses":{"401":{"description":"Unauthorized"},"403":{"description":"Forbidden"},"423":{"description":"Password confirmation required"},"default":{"description":"Response from the handler"}}},"head":{"summary":"HEAD /api/v1/auth/mfa","security":[{"bearerAuth":[]}],"x-strata-middleware":["csrf","authenticated","verified","identity"],"responses":{"401":{"description":"Unauthorized"},"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/register":{"post":{"summary":"POST /api/v1/auth/register","x-strata-middleware":["csrf","identity","register"],"responses":{"403":{"description":"Forbidden"},"429":{"description":"Too many requests"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/reset-password":{"post":{"summary":"POST /api/v1/auth/reset-password","security":[{"signedUrlAuth":[]}],"x-strata-middleware":["csrf","signed","identity"],"responses":{"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/tokens":{"post":{"summary":"POST /api/v1/auth/tokens","x-strata-middleware":["csrf","identity"],"responses":{"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/verification-notification":{"post":{"summary":"POST /api/v1/auth/verification-notification","security":[{"bearerAuth":[]}],"x-strata-middleware":["csrf","authenticated","identity"],"responses":{"401":{"description":"Unauthorized"},"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/verify-email":{"post":{"summary":"POST /api/v1/auth/verify-email","security":[{"signedUrlAuth":[]}],"x-strata-middleware":["csrf","signed","identity"],"responses":{"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/scim/v2/ServiceProviderConfig":{"get":{"summary":"GET /scim/v2/ServiceProviderConfig","security":[{"scimBearerAuth":[]}],"x-strata-middleware":["csrf-exempt","scim"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}},"head":{"summary":"HEAD /scim/v2/ServiceProviderConfig","security":[{"scimBearerAuth":[]}],"x-strata-middleware":["csrf-exempt","scim"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}}},"/scim/v2/Users":{"get":{"summary":"GET /scim/v2/Users","security":[{"scimBearerAuth":[]}],"x-strata-middleware":["csrf-exempt","scim"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}},"post":{"summary":"POST /scim/v2/Users","security":[{"scimBearerAuth":[]}],"x-strata-middleware":["csrf-exempt","scim"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}},"head":{"summary":"HEAD /scim/v2/Users","security":[{"scimBearerAuth":[]}],"x-strata-middleware":["csrf-exempt","scim"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}}},"/scim/v2/Users/{id}":{"get":{"summary":"GET /scim/v2/Users/:id","security":[{"scimBearerAuth":[]}],"x-strata-middleware":["csrf-exempt","scim"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}},"put":{"summary":"PUT /scim/v2/Users/:id","security":[{"scimBearerAuth":[]}],"x-strata-middleware":["csrf-exempt","scim"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}},"patch":{"summary":"PATCH /scim/v2/Users/:id","security":[{"scimBearerAuth":[]}],"x-strata-middleware":["csrf-exempt","scim"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}},"delete":{"summary":"DELETE /scim/v2/Users/:id","security":[{"scimBearerAuth":[]}],"x-strata-middleware":["csrf-exempt","scim"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}},"head":{"summary":"HEAD /scim/v2/Users/:id","security":[{"scimBearerAuth":[]}],"x-strata-middleware":["csrf-exempt","scim"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}}}} as const;
  constructor(private readonly baseUrl = "http://localhost:3000/api") {}

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    return await fetch(`${this.baseUrl}${path}`, init);
  }

  async getHealth(init: RequestInit = {}): Promise<Response> {
    return await this.request("/health", { ...init, method: "GET" });
  }

  async headHealth(init: RequestInit = {}): Promise<Response> {
    return await this.request("/health", { ...init, method: "HEAD" });
  }

  async postHealth(init: RequestInit = {}): Promise<Response> {
    return await this.request("/health", { ...init, method: "POST" });
  }

  async putHealth(init: RequestInit = {}): Promise<Response> {
    return await this.request("/health", { ...init, method: "PUT" });
  }

  async deleteHealth(init: RequestInit = {}): Promise<Response> {
    return await this.request("/health", { ...init, method: "DELETE" });
  }

  async patchHealth(init: RequestInit = {}): Promise<Response> {
    return await this.request("/health", { ...init, method: "PATCH" });
  }

  async optionsHealth(init: RequestInit = {}): Promise<Response> {
    return await this.request("/health", { ...init, method: "OPTIONS" });
  }

  async traceHealth(init: RequestInit = {}): Promise<Response> {
    return await this.request("/health", { ...init, method: "TRACE" });
  }

  async getMetrics(init: RequestInit = {}): Promise<Response> {
    return await this.request("/metrics", { ...init, method: "GET" });
  }

  async headMetrics(init: RequestInit = {}): Promise<Response> {
    return await this.request("/metrics", { ...init, method: "HEAD" });
  }

  async postMetrics(init: RequestInit = {}): Promise<Response> {
    return await this.request("/metrics", { ...init, method: "POST" });
  }

  async putMetrics(init: RequestInit = {}): Promise<Response> {
    return await this.request("/metrics", { ...init, method: "PUT" });
  }

  async deleteMetrics(init: RequestInit = {}): Promise<Response> {
    return await this.request("/metrics", { ...init, method: "DELETE" });
  }

  async patchMetrics(init: RequestInit = {}): Promise<Response> {
    return await this.request("/metrics", { ...init, method: "PATCH" });
  }

  async optionsMetrics(init: RequestInit = {}): Promise<Response> {
    return await this.request("/metrics", { ...init, method: "OPTIONS" });
  }

  async traceMetrics(init: RequestInit = {}): Promise<Response> {
    return await this.request("/metrics", { ...init, method: "TRACE" });
  }

  async getReady(init: RequestInit = {}): Promise<Response> {
    return await this.request("/ready", { ...init, method: "GET" });
  }

  async headReady(init: RequestInit = {}): Promise<Response> {
    return await this.request("/ready", { ...init, method: "HEAD" });
  }

  async postReady(init: RequestInit = {}): Promise<Response> {
    return await this.request("/ready", { ...init, method: "POST" });
  }

  async putReady(init: RequestInit = {}): Promise<Response> {
    return await this.request("/ready", { ...init, method: "PUT" });
  }

  async deleteReady(init: RequestInit = {}): Promise<Response> {
    return await this.request("/ready", { ...init, method: "DELETE" });
  }

  async patchReady(init: RequestInit = {}): Promise<Response> {
    return await this.request("/ready", { ...init, method: "PATCH" });
  }

  async optionsReady(init: RequestInit = {}): Promise<Response> {
    return await this.request("/ready", { ...init, method: "OPTIONS" });
  }

  async traceReady(init: RequestInit = {}): Promise<Response> {
    return await this.request("/ready", { ...init, method: "TRACE" });
  }

  async postAuthToken(init: RequestInit = {}): Promise<Response> {
    return await this.request("/auth/token", { ...init, method: "POST" });
  }

  async getUser(init: RequestInit = {}): Promise<Response> {
    return await this.request("/user", { ...init, method: "GET" });
  }

  async headUser(init: RequestInit = {}): Promise<Response> {
    return await this.request("/user", { ...init, method: "HEAD" });
  }

  async postV1AuthConfirmPassword(init: RequestInit = {}): Promise<Response> {
    return await this.request("/v1/auth/confirm-password", { ...init, method: "POST" });
  }

  async postV1AuthCredentials(init: RequestInit = {}): Promise<Response> {
    return await this.request("/v1/auth/credentials", { ...init, method: "POST" });
  }

  async getV1AuthCsrf(init: RequestInit = {}): Promise<Response> {
    return await this.request("/v1/auth/csrf", { ...init, method: "GET" });
  }

  async headV1AuthCsrf(init: RequestInit = {}): Promise<Response> {
    return await this.request("/v1/auth/csrf", { ...init, method: "HEAD" });
  }

  async postV1AuthForgotPassword(init: RequestInit = {}): Promise<Response> {
    return await this.request("/v1/auth/forgot-password", { ...init, method: "POST" });
  }

  async postV1AuthLogin(init: RequestInit = {}): Promise<Response> {
    return await this.request("/v1/auth/login", { ...init, method: "POST" });
  }

  async postV1AuthLogout(init: RequestInit = {}): Promise<Response> {
    return await this.request("/v1/auth/logout", { ...init, method: "POST" });
  }

  async getV1AuthMe(init: RequestInit = {}): Promise<Response> {
    return await this.request("/v1/auth/me", { ...init, method: "GET" });
  }

  async headV1AuthMe(init: RequestInit = {}): Promise<Response> {
    return await this.request("/v1/auth/me", { ...init, method: "HEAD" });
  }

  async getV1AuthMfa(init: RequestInit = {}): Promise<Response> {
    return await this.request("/v1/auth/mfa", { ...init, method: "GET" });
  }

  async postV1AuthMfa(init: RequestInit = {}): Promise<Response> {
    return await this.request("/v1/auth/mfa", { ...init, method: "POST" });
  }

  async headV1AuthMfa(init: RequestInit = {}): Promise<Response> {
    return await this.request("/v1/auth/mfa", { ...init, method: "HEAD" });
  }

  async postV1AuthRegister(init: RequestInit = {}): Promise<Response> {
    return await this.request("/v1/auth/register", { ...init, method: "POST" });
  }

  async postV1AuthResetPassword(init: RequestInit = {}): Promise<Response> {
    return await this.request("/v1/auth/reset-password", { ...init, method: "POST" });
  }

  async postV1AuthTokens(init: RequestInit = {}): Promise<Response> {
    return await this.request("/v1/auth/tokens", { ...init, method: "POST" });
  }

  async postV1AuthVerificationNotification(init: RequestInit = {}): Promise<Response> {
    return await this.request("/v1/auth/verification-notification", { ...init, method: "POST" });
  }

  async postV1AuthVerifyEmail(init: RequestInit = {}): Promise<Response> {
    return await this.request("/v1/auth/verify-email", { ...init, method: "POST" });
  }

  async getAuthSaml(init: RequestInit = {}): Promise<Response> {
    return await this.request("/auth/saml", { ...init, method: "GET" });
  }

  async headAuthSaml(init: RequestInit = {}): Promise<Response> {
    return await this.request("/auth/saml", { ...init, method: "HEAD" });
  }

  async postAuthSamlAcs(init: RequestInit = {}): Promise<Response> {
    return await this.request("/auth/saml/acs", { ...init, method: "POST" });
  }

  async getScimV2ServiceProviderConfig(init: RequestInit = {}): Promise<Response> {
    return await this.request("/scim/v2/ServiceProviderConfig", { ...init, method: "GET" });
  }

  async headScimV2ServiceProviderConfig(init: RequestInit = {}): Promise<Response> {
    return await this.request("/scim/v2/ServiceProviderConfig", { ...init, method: "HEAD" });
  }

  async getScimV2Users(init: RequestInit = {}): Promise<Response> {
    return await this.request("/scim/v2/Users", { ...init, method: "GET" });
  }

  async postScimV2Users(init: RequestInit = {}): Promise<Response> {
    return await this.request("/scim/v2/Users", { ...init, method: "POST" });
  }

  async headScimV2Users(init: RequestInit = {}): Promise<Response> {
    return await this.request("/scim/v2/Users", { ...init, method: "HEAD" });
  }

  async getScimV2UsersId(init: RequestInit = {}): Promise<Response> {
    return await this.request("/scim/v2/Users/{id}", { ...init, method: "GET" });
  }

  async putScimV2UsersId(init: RequestInit = {}): Promise<Response> {
    return await this.request("/scim/v2/Users/{id}", { ...init, method: "PUT" });
  }

  async patchScimV2UsersId(init: RequestInit = {}): Promise<Response> {
    return await this.request("/scim/v2/Users/{id}", { ...init, method: "PATCH" });
  }

  async deleteScimV2UsersId(init: RequestInit = {}): Promise<Response> {
    return await this.request("/scim/v2/Users/{id}", { ...init, method: "DELETE" });
  }

  async headScimV2UsersId(init: RequestInit = {}): Promise<Response> {
    return await this.request("/scim/v2/Users/{id}", { ...init, method: "HEAD" });
  }

}
