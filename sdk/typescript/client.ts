export class StrataClient {
  static readonly operationContracts = {"/api/user":{"get":{"summary":"Read the current account","responses":{"200":{"description":"Successful response","content":{"application/json":{"schema":{"type":"object","properties":{"id":{"type":"integer","minimum":1},"name":{"type":["string","null"]},"email":{"type":["string","null"],"format":"email"},"platformRole":{"type":"string"},"abilities":{"type":"array","items":{"type":"string"}},"workspace":{"type":"object","properties":{"id":{"type":"integer","minimum":1},"slug":{"type":"string"},"role":{"type":["string","null"]},"effectiveRole":{"type":["string","null"]}},"required":["id","slug","role","effectiveRole"],"additionalProperties":false}},"required":["id","name","email","platformRole","abilities","workspace"],"additionalProperties":false}}}},"401":{"description":"Unauthorized"}},"security":[{"bearerAuth":[]},{"basicAuth":[]},{"sessionCookieDevelopment":[]},{"sessionCookieProduction":[]}],"x-strata-token-access":"identity","x-strata-workspace":"account","x-strata-middleware":["csrf","token:identity","authenticated","identity","workspace:account"]}},"/api/v1/auth/confirm-password":{"post":{"security":[{"basicAuth":[]},{"sessionCookieDevelopment":[],"csrfCookieDevelopment":[],"csrfHeader":[]},{"sessionCookieProduction":[],"csrfCookieProduction":[],"csrfHeader":[]}],"x-strata-token-access":"denied","x-strata-workspace":"account","x-strata-middleware":["csrf","token:denied","authenticated","verified","identity","workspace:account"],"responses":{"401":{"description":"Unauthorized"},"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/credentials":{"post":{"security":[{"basicAuth":[]},{"sessionCookieDevelopment":[],"csrfCookieDevelopment":[],"csrfHeader":[]},{"sessionCookieProduction":[],"csrfCookieProduction":[],"csrfHeader":[]}],"x-strata-token-access":"denied","x-strata-workspace":"account","x-strata-middleware":["csrf","token:denied","authenticated","identity","workspace:account"],"responses":{"401":{"description":"Unauthorized"},"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/csrf":{"get":{"summary":"Fetch a browser CSRF token","responses":{"200":{"description":"Successful response","content":{"application/json":{"schema":{"type":"object","properties":{"token":{"type":"string"}},"required":["token"],"additionalProperties":false}}}}},"x-strata-token-access":"denied","x-strata-workspace":"required","x-strata-middleware":["csrf","token:denied"]}},"/api/v1/auth/email":{"patch":{"security":[{"bearerAuth":[]},{"basicAuth":[]},{"sessionCookieDevelopment":[],"csrfCookieDevelopment":[],"csrfHeader":[]},{"sessionCookieProduction":[],"csrfCookieProduction":[],"csrfHeader":[]}],"x-strata-token-access":"identity","x-strata-workspace":"account","x-strata-middleware":["csrf","token:identity","authenticated","identity","workspace:account"],"responses":{"401":{"description":"Unauthorized"},"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/forgot-password":{"post":{"summary":"Request a password reset","requestBody":{"required":true,"content":{"application/json":{"schema":{"type":"object","properties":{"email":{"allOf":[{"type":"string"},{"maxLength":254},{"type":"string","format":"email"}]}},"required":["email"]}}}},"security":[{"basicAuth":[]},{"csrfCookieDevelopment":[],"csrfHeader":[]},{"csrfCookieProduction":[],"csrfHeader":[]}],"x-strata-token-access":"denied","x-strata-workspace":"account","x-strata-middleware":["csrf","token:denied","identity","workspace:account"],"responses":{"400":{"description":"Malformed JSON request"},"403":{"description":"Forbidden"},"422":{"description":"Request validation failed","content":{"application/json":{"schema":{"$ref":"#/components/schemas/ErrorResponse"}}}},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/login":{"post":{"summary":"Sign in with a browser session","responses":{"200":{"description":"Session and refreshed CSRF cookies issued"},"400":{"description":"Malformed JSON request"},"401":{"description":"Additional authentication required"},"403":{"description":"Forbidden"},"422":{"description":"Request validation failed","content":{"application/json":{"schema":{"$ref":"#/components/schemas/ErrorResponse"}}}}},"requestBody":{"required":true,"content":{"application/json":{"schema":{"type":"object","properties":{"email":{"allOf":[{"type":"string"},{"maxLength":254},{"type":"string","format":"email"}]},"password":{"allOf":[{"type":"string"},{"maxLength":1024}]},"mfa_code":{"allOf":[{"type":"string"},{"maxLength":128}]}},"required":["email","password"]}}}},"security":[{"basicAuth":[]},{"csrfCookieDevelopment":[],"csrfHeader":[]},{"csrfCookieProduction":[],"csrfHeader":[]}],"x-strata-token-access":"denied","x-strata-workspace":"account","x-strata-middleware":["csrf","token:denied","identity","workspace:account"]}},"/api/v1/auth/logout":{"post":{"security":[{"bearerAuth":[]},{"basicAuth":[]},{"csrfCookieDevelopment":[],"csrfHeader":[]},{"csrfCookieProduction":[],"csrfHeader":[]}],"x-strata-token-access":"identity","x-strata-workspace":"account","x-strata-middleware":["csrf","token:identity","identity","workspace:account"],"responses":{"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/me":{"get":{"summary":"Read the current account","responses":{"200":{"description":"Successful response","content":{"application/json":{"schema":{"type":"object","properties":{"id":{"type":"integer","minimum":1},"name":{"type":["string","null"]},"email":{"type":["string","null"],"format":"email"},"platformRole":{"type":"string"},"abilities":{"type":"array","items":{"type":"string"}},"workspace":{"type":"object","properties":{"id":{"type":"integer","minimum":1},"slug":{"type":"string"},"role":{"type":["string","null"]},"effectiveRole":{"type":["string","null"]}},"required":["id","slug","role","effectiveRole"],"additionalProperties":false}},"required":["id","name","email","platformRole","abilities","workspace"],"additionalProperties":false}}}},"401":{"description":"Unauthorized"}},"security":[{"bearerAuth":[]},{"basicAuth":[]},{"sessionCookieDevelopment":[]},{"sessionCookieProduction":[]}],"x-strata-token-access":"identity","x-strata-workspace":"account","x-strata-middleware":["csrf","token:identity","authenticated","identity","workspace:account"]}},"/api/v1/auth/mfa":{"get":{"security":[{"basicAuth":[]},{"sessionCookieDevelopment":[]},{"sessionCookieProduction":[]}],"x-strata-token-access":"denied","x-strata-workspace":"account","x-strata-middleware":["csrf","token:denied","authenticated","verified","identity","workspace:account"],"responses":{"401":{"description":"Unauthorized"},"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}},"post":{"security":[{"basicAuth":[]},{"sessionCookieDevelopment":[],"csrfCookieDevelopment":[],"csrfHeader":[]},{"sessionCookieProduction":[],"csrfCookieProduction":[],"csrfHeader":[]}],"x-strata-token-access":"denied","x-strata-workspace":"account","x-strata-middleware":["csrf","token:denied","authenticated","verified","password-confirm","identity","workspace:account"],"responses":{"401":{"description":"Unauthorized"},"403":{"description":"Forbidden"},"423":{"description":"Password confirmation required"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/mfa/management":{"post":{"security":[{"basicAuth":[]},{"sessionCookieDevelopment":[],"csrfCookieDevelopment":[],"csrfHeader":[]},{"sessionCookieProduction":[],"csrfCookieProduction":[],"csrfHeader":[]}],"x-strata-token-access":"denied","x-strata-workspace":"account","x-strata-middleware":["csrf","token:denied","authenticated","verified","identity","workspace:account"],"responses":{"401":{"description":"Unauthorized"},"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/password":{"patch":{"security":[{"bearerAuth":[]},{"basicAuth":[]},{"sessionCookieDevelopment":[],"csrfCookieDevelopment":[],"csrfHeader":[]},{"sessionCookieProduction":[],"csrfCookieProduction":[],"csrfHeader":[]}],"x-strata-token-access":"identity","x-strata-workspace":"account","x-strata-middleware":["csrf","token:identity","authenticated","identity","workspace:account"],"responses":{"401":{"description":"Unauthorized"},"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/register":{"post":{"summary":"Register an account","responses":{"201":{"description":"Registration request accepted"},"400":{"description":"Malformed JSON request"},"403":{"description":"Forbidden"},"422":{"description":"Request validation failed","content":{"application/json":{"schema":{"$ref":"#/components/schemas/ErrorResponse"}}}},"429":{"description":"Too many requests"}},"requestBody":{"required":true,"content":{"application/json":{"schema":{"type":"object","properties":{"name":{"allOf":[{"type":"string"},{"maxLength":200}]},"email":{"allOf":[{"type":"string"},{"maxLength":254},{"type":"string","format":"email"}]},"password":{"allOf":[{"type":"string"},{"minLength":8},{"maxLength":1024}]}},"required":["name","email","password"]}}}},"security":[{"basicAuth":[]},{"csrfCookieDevelopment":[],"csrfHeader":[]},{"csrfCookieProduction":[],"csrfHeader":[]}],"x-strata-token-access":"denied","x-strata-workspace":"account","x-strata-middleware":["csrf","token:denied","identity","workspace:account","register"]}},"/api/v1/auth/reset-password":{"post":{"summary":"Complete a password reset","parameters":[{"in":"query","name":"token","required":true,"description":"Token from the issued link.","schema":{"type":"string"}},{"in":"query","name":"workspace","required":true,"description":"Workspace from the issued link.","schema":{"type":"integer","minimum":1}},{"in":"query","name":"email","required":true,"description":"Email from the issued link.","schema":{"type":"string","format":"email"}},{"name":"expires","in":"query","required":true,"description":"Unix expiry from the issued signed URL.","schema":{"type":"integer","minimum":1,"maximum":9007199254740991}}],"requestBody":{"required":true,"content":{"application/json":{"schema":{"type":"object","properties":{"password":{"type":"string","minLength":8,"maxLength":1024}},"required":["password"]}}}},"security":[{"basicAuth":[],"signedUrlAuth":[]},{"csrfCookieDevelopment":[],"csrfHeader":[],"signedUrlAuth":[]},{"csrfCookieProduction":[],"csrfHeader":[],"signedUrlAuth":[]}],"x-strata-token-access":"denied","x-strata-workspace":"account","x-strata-middleware":["csrf","token:denied","signed","identity","workspace:account"],"responses":{"400":{"description":"Malformed JSON request"},"403":{"description":"Forbidden"},"422":{"description":"Request validation failed","content":{"application/json":{"schema":{"$ref":"#/components/schemas/ErrorResponse"}}}},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/tokens":{"post":{"summary":"Issue an API token","responses":{"200":{"description":"Successful response","content":{"application/json":{"schema":{"type":"object","properties":{"token":{"type":"string"},"expires_at":{"type":"string","format":"date-time"}},"required":["token","expires_at"],"additionalProperties":false}}}},"400":{"description":"Malformed JSON request"},"401":{"description":"Additional authentication required"},"403":{"description":"Forbidden"},"422":{"description":"Request validation failed","content":{"application/json":{"schema":{"$ref":"#/components/schemas/ErrorResponse"}}}}},"requestBody":{"required":true,"content":{"application/json":{"schema":{"allOf":[{"type":"object","properties":{"email":{"allOf":[{"type":"string"},{"maxLength":254},{"type":"string","format":"email"}]},"password":{"allOf":[{"type":"string"},{"maxLength":1024}]},"mfa_code":{"allOf":[{"type":"string"},{"maxLength":128}]},"token_name":{"allOf":[{"type":"string"},{"minLength":1},{"maxLength":80},{"pattern":"^[^\\p{Cc}]+$"}]},"abilities":{},"expires_in_days":{}},"required":["email","password"]},{"properties":{"abilities":{"type":"array","maxItems":64,"items":{"type":"string","pattern":"^[\\w][\\w.:-]{0,99}$"}},"expires_in_days":{"type":"integer","minimum":1,"maximum":9007199254740991}}}]}}}},"security":[{"basicAuth":[]},{"csrfCookieDevelopment":[],"csrfHeader":[]},{"csrfCookieProduction":[],"csrfHeader":[]}],"x-strata-token-access":"denied","x-strata-workspace":"account","x-strata-middleware":["csrf","token:denied","identity","workspace:account"]}},"/api/v1/auth/verification-notification":{"post":{"security":[{"bearerAuth":[]},{"basicAuth":[]},{"sessionCookieDevelopment":[],"csrfCookieDevelopment":[],"csrfHeader":[]},{"sessionCookieProduction":[],"csrfCookieProduction":[],"csrfHeader":[]}],"x-strata-token-access":"identity","x-strata-workspace":"account","x-strata-middleware":["csrf","token:identity","authenticated","identity","workspace:account"],"responses":{"401":{"description":"Unauthorized"},"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/verify-email":{"post":{"summary":"Verify the account email","parameters":[{"in":"query","name":"token","required":true,"description":"Token from the issued link.","schema":{"type":"string"}},{"in":"query","name":"workspace","required":true,"description":"Workspace from the issued link.","schema":{"type":"integer","minimum":1}},{"name":"expires","in":"query","required":true,"description":"Unix expiry from the issued signed URL.","schema":{"type":"integer","minimum":1,"maximum":9007199254740991}}],"security":[{"basicAuth":[],"signedUrlAuth":[]},{"csrfCookieDevelopment":[],"csrfHeader":[],"signedUrlAuth":[]},{"csrfCookieProduction":[],"csrfHeader":[],"signedUrlAuth":[]}],"x-strata-token-access":"denied","x-strata-workspace":"account","x-strata-middleware":["csrf","token:denied","signed","identity","workspace:account"],"responses":{"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/v1/auth/workspace-invitation":{"post":{"security":[{"bearerAuth":[]},{"basicAuth":[]},{"sessionCookieDevelopment":[],"csrfCookieDevelopment":[],"csrfHeader":[]},{"sessionCookieProduction":[],"csrfCookieProduction":[],"csrfHeader":[]}],"x-strata-token-access":"identity","x-strata-workspace":"account","x-strata-middleware":["csrf","token:identity","authenticated","verified","identity","workspace:account"],"responses":{"401":{"description":"Unauthorized"},"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/api/v1/workspace/memberships":{"post":{"security":[{"bearerAuth":[]},{"basicAuth":[]},{"sessionCookieDevelopment":[],"csrfCookieDevelopment":[],"csrfHeader":[]},{"sessionCookieProduction":[],"csrfCookieProduction":[],"csrfHeader":[]}],"x-strata-token-access":{"ability":"workspace:manage"},"x-strata-workspace":"required","x-strata-middleware":["csrf","authenticated","verified","ability:workspace:manage"],"responses":{"401":{"description":"Unauthorized"},"403":{"description":"Forbidden"},"default":{"description":"Response from the handler"}}}},"/scim/v2/ServiceProviderConfig":{"get":{"security":[{"scimBearerAuth":[]}],"x-strata-workspace":"required","x-strata-middleware":["csrf-exempt","scim"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}}},"/scim/v2/Users":{"get":{"security":[{"scimBearerAuth":[]}],"x-strata-workspace":"required","x-strata-middleware":["csrf-exempt","scim"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}},"post":{"security":[{"scimBearerAuth":[]}],"x-strata-workspace":"required","x-strata-middleware":["csrf-exempt","scim"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}}},"/scim/v2/Users/{id}":{"get":{"parameters":[{"name":"id","in":"path","required":true,"schema":{"type":"string"}}],"security":[{"scimBearerAuth":[]}],"x-strata-workspace":"required","x-strata-middleware":["csrf-exempt","scim"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}},"put":{"parameters":[{"name":"id","in":"path","required":true,"schema":{"type":"string"}}],"security":[{"scimBearerAuth":[]}],"x-strata-workspace":"required","x-strata-middleware":["csrf-exempt","scim"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}},"patch":{"parameters":[{"name":"id","in":"path","required":true,"schema":{"type":"string"}}],"security":[{"scimBearerAuth":[]}],"x-strata-workspace":"required","x-strata-middleware":["csrf-exempt","scim"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}},"delete":{"parameters":[{"name":"id","in":"path","required":true,"schema":{"type":"string"}}],"security":[{"scimBearerAuth":[]}],"x-strata-workspace":"required","x-strata-middleware":["csrf-exempt","scim"],"responses":{"401":{"description":"Unauthorized"},"default":{"description":"Response from the handler"}}}}} as const;
  constructor(private readonly baseUrl = "/") {}

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    return await fetch(`${this.baseUrl.replace(/\/+$/, "")}${path}`, init);
  }

  async getUser(init: RequestInit = {}): Promise<Response> {
    return await this.request("/api/user", { ...init, method: "GET" });
  }

  async postV1AuthConfirmPassword(init: RequestInit = {}): Promise<Response> {
    return await this.request("/api/v1/auth/confirm-password", { ...init, method: "POST" });
  }

  async postV1AuthCredentials(init: RequestInit = {}): Promise<Response> {
    return await this.request("/api/v1/auth/credentials", { ...init, method: "POST" });
  }

  async getV1AuthCsrf(init: RequestInit = {}): Promise<Response> {
    return await this.request("/api/v1/auth/csrf", { ...init, method: "GET" });
  }

  async patchV1AuthEmail(init: RequestInit = {}): Promise<Response> {
    return await this.request("/api/v1/auth/email", { ...init, method: "PATCH" });
  }

  async postV1AuthForgotPassword(init: RequestInit = {}): Promise<Response> {
    return await this.request("/api/v1/auth/forgot-password", { ...init, method: "POST" });
  }

  async postV1AuthLogin(init: RequestInit = {}): Promise<Response> {
    return await this.request("/api/v1/auth/login", { ...init, method: "POST" });
  }

  async postV1AuthLogout(init: RequestInit = {}): Promise<Response> {
    return await this.request("/api/v1/auth/logout", { ...init, method: "POST" });
  }

  async getV1AuthMe(init: RequestInit = {}): Promise<Response> {
    return await this.request("/api/v1/auth/me", { ...init, method: "GET" });
  }

  async getV1AuthMfa(init: RequestInit = {}): Promise<Response> {
    return await this.request("/api/v1/auth/mfa", { ...init, method: "GET" });
  }

  async postV1AuthMfa(init: RequestInit = {}): Promise<Response> {
    return await this.request("/api/v1/auth/mfa", { ...init, method: "POST" });
  }

  async postV1AuthMfaManagement(init: RequestInit = {}): Promise<Response> {
    return await this.request("/api/v1/auth/mfa/management", { ...init, method: "POST" });
  }

  async patchV1AuthPassword(init: RequestInit = {}): Promise<Response> {
    return await this.request("/api/v1/auth/password", { ...init, method: "PATCH" });
  }

  async postV1AuthRegister(init: RequestInit = {}): Promise<Response> {
    return await this.request("/api/v1/auth/register", { ...init, method: "POST" });
  }

  async postV1AuthResetPassword(init: RequestInit & { operationQuery: { "token": string; "workspace": number; "email": string; "expires": number; "signature": string } }): Promise<Response> {
    const headers = new Headers(init.headers);
    let path = "/api/v1/auth/reset-password";
    if (init.operationQuery?.["token"] === undefined) throw new TypeError("Required operation query parameter: token");
    if (init.operationQuery?.["workspace"] === undefined) throw new TypeError("Required operation query parameter: workspace");
    if (init.operationQuery?.["email"] === undefined) throw new TypeError("Required operation query parameter: email");
    if (init.operationQuery?.["expires"] === undefined) throw new TypeError("Required operation query parameter: expires");
    if (init.operationQuery?.["signature"] === undefined) throw new TypeError("Required operation query parameter: signature");
    const query = new URLSearchParams();
    if (init.operationQuery?.["token"] !== undefined) query.set("token", String(init.operationQuery["token"]));
    if (init.operationQuery?.["workspace"] !== undefined) query.set("workspace", String(init.operationQuery["workspace"]));
    if (init.operationQuery?.["email"] !== undefined) query.set("email", String(init.operationQuery["email"]));
    if (init.operationQuery?.["expires"] !== undefined) query.set("expires", String(init.operationQuery["expires"]));
    if (init.operationQuery?.["signature"] !== undefined) query.set("signature", String(init.operationQuery["signature"]));
    if (query.size) path += '?' + query.toString();
    const { operationQuery: _operationQuery, ...requestInit } = init;
    return await this.request(path, { ...requestInit, headers, method: "POST" });
  }

  async postV1AuthTokens(init: RequestInit = {}): Promise<Response> {
    return await this.request("/api/v1/auth/tokens", { ...init, method: "POST" });
  }

  async postV1AuthVerificationNotification(init: RequestInit = {}): Promise<Response> {
    return await this.request("/api/v1/auth/verification-notification", { ...init, method: "POST" });
  }

  async postV1AuthVerifyEmail(init: RequestInit & { operationQuery: { "token": string; "workspace": number; "expires": number; "signature": string } }): Promise<Response> {
    const headers = new Headers(init.headers);
    let path = "/api/v1/auth/verify-email";
    if (init.operationQuery?.["token"] === undefined) throw new TypeError("Required operation query parameter: token");
    if (init.operationQuery?.["workspace"] === undefined) throw new TypeError("Required operation query parameter: workspace");
    if (init.operationQuery?.["expires"] === undefined) throw new TypeError("Required operation query parameter: expires");
    if (init.operationQuery?.["signature"] === undefined) throw new TypeError("Required operation query parameter: signature");
    const query = new URLSearchParams();
    if (init.operationQuery?.["token"] !== undefined) query.set("token", String(init.operationQuery["token"]));
    if (init.operationQuery?.["workspace"] !== undefined) query.set("workspace", String(init.operationQuery["workspace"]));
    if (init.operationQuery?.["expires"] !== undefined) query.set("expires", String(init.operationQuery["expires"]));
    if (init.operationQuery?.["signature"] !== undefined) query.set("signature", String(init.operationQuery["signature"]));
    if (query.size) path += '?' + query.toString();
    const { operationQuery: _operationQuery, ...requestInit } = init;
    return await this.request(path, { ...requestInit, headers, method: "POST" });
  }

  async postV1AuthWorkspaceInvitation(init: RequestInit = {}): Promise<Response> {
    return await this.request("/api/v1/auth/workspace-invitation", { ...init, method: "POST" });
  }

  async postV1WorkspaceMemberships(init: RequestInit = {}): Promise<Response> {
    return await this.request("/api/v1/workspace/memberships", { ...init, method: "POST" });
  }

  async getAuthSaml(init: RequestInit = {}): Promise<Response> {
    return await this.request("/auth/saml", { ...init, method: "GET" });
  }

  async postAuthSamlAcs(init: RequestInit = {}): Promise<Response> {
    return await this.request("/auth/saml/acs", { ...init, method: "POST" });
  }

  async getHealth(init: RequestInit = {}): Promise<Response> {
    return await this.request("/health", { ...init, method: "GET" });
  }

  async getLive(init: RequestInit = {}): Promise<Response> {
    return await this.request("/live", { ...init, method: "GET" });
  }

  async getMetrics(init: RequestInit = {}): Promise<Response> {
    return await this.request("/metrics", { ...init, method: "GET" });
  }

  async getReady(init: RequestInit = {}): Promise<Response> {
    return await this.request("/ready", { ...init, method: "GET" });
  }

  async getScimV2ServiceProviderConfig(init: RequestInit = {}): Promise<Response> {
    return await this.request("/scim/v2/ServiceProviderConfig", { ...init, method: "GET" });
  }

  async getScimV2Users(init: RequestInit = {}): Promise<Response> {
    return await this.request("/scim/v2/Users", { ...init, method: "GET" });
  }

  async postScimV2Users(init: RequestInit = {}): Promise<Response> {
    return await this.request("/scim/v2/Users", { ...init, method: "POST" });
  }

  async getScimV2UsersId(init: RequestInit & { operationPath: { "id": string } }): Promise<Response> {
    const headers = new Headers(init.headers);
    let path = "/scim/v2/Users/{id}";
    if (init.operationPath?.["id"] === undefined) throw new TypeError("Required operation path parameter: id");
    if (init.operationPath?.["id"] !== undefined) path = path.replaceAll("{id}", encodeURIComponent(String(init.operationPath["id"])));
    const { operationPath: _operationPath, ...requestInit } = init;
    return await this.request(path, { ...requestInit, headers, method: "GET" });
  }

  async putScimV2UsersId(init: RequestInit & { operationPath: { "id": string } }): Promise<Response> {
    const headers = new Headers(init.headers);
    let path = "/scim/v2/Users/{id}";
    if (init.operationPath?.["id"] === undefined) throw new TypeError("Required operation path parameter: id");
    if (init.operationPath?.["id"] !== undefined) path = path.replaceAll("{id}", encodeURIComponent(String(init.operationPath["id"])));
    const { operationPath: _operationPath, ...requestInit } = init;
    return await this.request(path, { ...requestInit, headers, method: "PUT" });
  }

  async patchScimV2UsersId(init: RequestInit & { operationPath: { "id": string } }): Promise<Response> {
    const headers = new Headers(init.headers);
    let path = "/scim/v2/Users/{id}";
    if (init.operationPath?.["id"] === undefined) throw new TypeError("Required operation path parameter: id");
    if (init.operationPath?.["id"] !== undefined) path = path.replaceAll("{id}", encodeURIComponent(String(init.operationPath["id"])));
    const { operationPath: _operationPath, ...requestInit } = init;
    return await this.request(path, { ...requestInit, headers, method: "PATCH" });
  }

  async deleteScimV2UsersId(init: RequestInit & { operationPath: { "id": string } }): Promise<Response> {
    const headers = new Headers(init.headers);
    let path = "/scim/v2/Users/{id}";
    if (init.operationPath?.["id"] === undefined) throw new TypeError("Required operation path parameter: id");
    if (init.operationPath?.["id"] !== undefined) path = path.replaceAll("{id}", encodeURIComponent(String(init.operationPath["id"])));
    const { operationPath: _operationPath, ...requestInit } = init;
    return await this.request(path, { ...requestInit, headers, method: "DELETE" });
  }

}
