import type { RenderedHttpFeature } from './controllerActions.ts';
import type { StarterFeaturePlan } from './featurePlan.ts';

export function renderPasskeys({ decisions: d }: StarterFeaturePlan): RenderedHttpFeature {
	const controller = `import * as protocol from "@simplewebauthn/server";
import { passkeyAccount } from "@getstrata/bootstrap/auth/passkeys";
import type { AppRouteMap, ModuleRouteContext } from "@getstrata/bootstrap/contracts";
import type { BusinessRequestPorts } from "@getstrata/bootstrap/persistenceContracts";
import { completePasswordLogin } from "@getstrata/core/auth/passwordLogin";
import { privateJsonResponse } from "@getstrata/core/http/response";
import { STARTER_AUTH_SERVICES } from "../../bootstrap/auth.ts";
import type { StarterAuthUserRecord } from "../../bootstrap/authDirectory.ts";
import { authenticatePasswordUser, runWithLockedAccount, runWithLoginUser, persistAuthRecovery, persistAuthTotp, recordAuthSuccess${d.cookie ? ', sessionUser' : ''}${d.token ? ', authTimestamp' : ''} } from "../auth/account.ts";
${
	d.token
		? `import { randomBytes } from "node:crypto";
import { hashApiToken } from "@getstrata/core/auth/tokenHash";
import { ApiToken } from "../../models/ApiToken.ts";`
		: ''
}

type Input = {
  action?:string;
  id?:string;
  name?:string;
  email?:string;
  password?:string;
  mfa_code?:string;
  mode?:string;
  registration?:protocol.RegistrationResponseJSON;
  assertion?:protocol.AuthenticationResponseJSON;
};

function deny() {
  return privateJsonResponse({error:"Passkey request denied."},{status:422});
}

export function passkeyRoutes({kernel,dependencies}: ModuleRouteContext): AppRouteMap {
  const services = dependencies.container.resolve(STARTER_AUTH_SERVICES);
  const origin = new URL(services.config.appUrl).origin;

  async function input(request:Request):Promise<Input|null>{
    if(request.headers.get("origin") !== origin || request.headers.get("content-type")?.split(";")[0] !== "application/json") return null;
    const body:Input|null = await request.json().catch(()=>null);
    if(!body || typeof body !== "object" || (body.mfa_code !== undefined && typeof body.mfa_code !== "string")) return null;
    if(body.id !== undefined && (typeof body.id !== "string" || !/^[a-zA-Z0-9_-]{1,1364}$/.test(body.id))) return null;
    if(body.assertion !== undefined && (!body.assertion || typeof body.assertion !== "object")) return null;
    return body;
  }

  function account(ports:BusinessRequestPorts, record:StarterAuthUserRecord) {
    if(!record.email || !record.is_active || !record.email_verified_at) return null;
    return passkeyAccount(protocol, services.config, ports.database, { ...record, email:record.email },${d.tenantTable ? 'String(ports.established.tenant.id)' : '"default"'});
  }

  return {
    "/api/v1/auth/passkeys":{
      GET:kernel.route(async(request,ports)=>{
        const {user,credentialSource} = await ports.auth.resolveWithSource(request);
        if(!user || ${d.cookie ? 'credentialSource !== "session"' : 'credentialSource !== "bearer" || user.tokenId === undefined'}) return deny();
        const {id,authVersion}=user;
        return runWithLockedAccount(ports, services, Number(id), async(record,child)=>{
          const keys = record && record.auth_version === authVersion && account(child,record);
          if(!keys) return deny();
          return privateJsonResponse({devices:await keys.devices()});
        });
      },{auth:"required",identity:true}),
      POST:kernel.route(async(request,ports)=>{
        const {user,credentialSource} = await ports.auth.resolveWithSource(request);
        if(!user || ${d.cookie ? 'credentialSource !== "session"' : 'credentialSource !== "bearer" || user.tokenId === undefined'}) return deny();
        const {id,authVersion}=user;
        const body = await input(request);
        if(!body) return deny();
        if(body.action === "options"){
          return runWithLockedAccount(ports, services, Number(id),async(record,child)=>{
            const keys = record && record.auth_version === authVersion && account(child,record);
            return keys ? privateJsonResponse(await keys.begin("register")) : deny();
          });
        }
        const {password} = body;
        if(typeof password !== "string" || !password) return deny();
        const {email} = await services.directory(ports).findByIdOrThrow(Number(id));
        if(!email) return deny();
        const refused = await services.credentialAdmission(request,email);
        if(refused) return refused;
        return runWithLoginUser(ports, services, email,password,async(record,child,verification)=>{
          if(!record || record.id !== Number(id) || record.auth_version !== authVersion) return deny();
          const keys = account(child,record);
          if(!keys) return deny();
          const result = await authenticatePasswordUser(child,services,record,password,body.mfa_code,verification);
          if(!result.ok) return deny();
          const name = typeof body.name === "string" ? body.name.trim() : "";
          if(body.action !== "remove" && (!name || name.length>80 || /[\\p{Cc}]/u.test(name))) return deny();
          if(body.action === "register" && body.registration){
            if(!await keys.register(body.registration,name)) return deny();
          } else if(body.action === "rename" && typeof body.id === "string"){
            if(!await keys.rename(body.id,name)) return deny();
          } else if(body.action === "remove" && typeof body.id === "string"){
            if(!await keys.remove(body.id)) return deny();
          } else return deny();
          return privateJsonResponse({devices:await keys.devices()});
        });
      },{auth:"required",identity:true})
    },
    "/api/v1/auth/passkeys/login":{
      POST:kernel.route(async(request,ports)=>{
        const body = await input(request);
        if(!body || typeof body.email !== "string") return deny();
        const email = body.email.trim().toLowerCase();
        if(!email || !email.includes("@") || email.length > 254 || /[\\p{Cc}]/u.test(email)) return deny();
        const { mode,assertion } = body;
        if(${[...(d.cookie ? ['mode !== "session"'] : []), ...(d.token ? ['mode !== "token"'] : [])].join(' && ')}) return deny();
        const refused = await services.credentialAdmission(request,email);
        if(refused) return refused;
        const candidate = await services.directory(ports).findByEmail(email);
        async function unknownAccount(){
          if(assertion) return deny();
          return privateJsonResponse(await protocol.generateAuthenticationOptions({rpID:new URL(origin).hostname,userVerification:"required"}));
        }
        if(!candidate) return unknownAccount();
        return runWithLockedAccount(ports, services, candidate.id,async(record,child)=>{
          if(!record || record.email !== email) return unknownAccount();
          const keys = account(child,record);
          if(!keys) return unknownAccount();
          if(!assertion) return privateJsonResponse(await keys.begin(mode));
          if(!await keys.authenticate(mode,assertion)) return deny();
          const mfa = completePasswordLogin(record,{mfaCode:body.mfa_code},services.mfaSecrets,services.config.tokenPepper);
          if(!mfa.ok) return deny();
          ${d.tenantTable ? `if(!await services.workspace.forIssuance(child.database,child.established.tenant.id,record)) return deny();` : ''}
          await persistAuthRecovery(child,record.id,record.mfa_recovery_codes,mfa.consumedRecoveryHash);
          await persistAuthTotp(child,record.id,record.mfa_secret,mfa.consumedTotpStep);
          ${
						d.cookie
							? `if(mode==="session"){
            const {setCookie} = await services.session(child).signIn(sessionUser(record),{request});
            const response = privateJsonResponse({ok:true});
            response.headers.append("set-cookie",setCookie);
            recordAuthSuccess(child,services,"login","passkey");
            return response;
          }`
							: ''
					}
          ${
						d.token
							? `const days = services.config.tokenExpiryDays;
          if(days === null) throw new Error("Missing API token expiry policy.");
          const plain = "strp_" + randomBytes(24).toString("hex");
          const expiresAt = new Date(Date.now()+days*86400000);
          await child.database.model(ApiToken).create({
            user_id:record.id,${d.tenantTable ? 'tenant_id:child.established.tenant.id,' : ''}
            name:"Passkey",token_hash:hashApiToken(plain,services.config.tokenPepper),
            abilities:"[]",expires_at:authTimestamp(child,expiresAt)
          });
          recordAuthSuccess(child,services,"login","passkey");
          return privateJsonResponse({token:plain,expires_at:expiresAt.toISOString()});`
							: 'return deny();'
					}
        });
      },{identity:true})
    }
  };
}
`;

	return {
		files: { 'http/controllers/PasskeyController.ts': controller },
		api: { name: 'passkeyRoutes', source: '' },
	};
}

export function renderPasskeyBrowser() {
	return `const panel = document.querySelector("[data-passkeys]");
if(panel && window.PublicKeyCredential?.parseCreationOptionsFromJSON && window.PublicKeyCredential.parseRequestOptionsFromJSON) {
  panel.hidden = false;
  const status = panel.querySelector("[role=status]");
  const endpoint = "/api/v1/auth/passkeys";
  const manage = panel.dataset.passkeys === "manage";
  const devices = panel.querySelector("select");
  const field = name => panel.querySelector("[name="+name+"]");
  const post = async(path,data) => {
    const {token} = await (await fetch("/api/v1/auth/csrf")).json();
    const response = await fetch(endpoint+path,{method:"POST",headers:{"Content-Type":"application/json","X-CSRF-Token":token},body:JSON.stringify(data)});
    if(!response.ok) throw new Error("Request rejected");
    return response.json();
  };
  function show({devices:rows}){
    devices.replaceChildren(...rows.map(device=>new Option(device.name,device.id)));
    status.textContent = rows.length ? "Saved passkeys: " + rows.length : "No passkeys saved.";
  }
  if(manage) fetch(endpoint).then(response=>response.json()).then(show).catch(()=>{
    status.textContent = "Verify your email before managing passkeys.";
  });
  panel.addEventListener("submit",async event=>{
    event.preventDefault();
    const action = event.submitter.value;
    status.textContent = "Waiting for your device…";
    try {
      const mfa_code = field("mfa_code").value;
      if(manage) {
        const data = {action,id:action==="register"?undefined:devices.value,name:field("name").value,password:field("password").value,mfa_code};
        if(action === "register"){
          const options = await post("",{action:"options"});
          const credential = await navigator.credentials.create({publicKey:PublicKeyCredential.parseCreationOptionsFromJSON(options)});
          data.registration = credential.toJSON();
        }
        show(await post("",data));
        panel.reset();
      } else {
        const data = {email:field("email").value,mode:"session"};
        const options = await post("/login",data);
        const credential = await navigator.credentials.get({publicKey:PublicKeyCredential.parseRequestOptionsFromJSON(options)});
        await post("/login",{...data,assertion:credential.toJSON(),mfa_code});
        location.assign("/");
      }
    } catch {
      status.textContent = "Passkey request failed. Check your credentials or use password recovery.";
    }
  });
}
`;
}

export function passkeyPanel(manage: boolean) {
	return `<form hidden method="post" data-passkeys="${manage ? 'manage' : 'login'}">
<h2>${manage ? 'Manage passkeys' : 'Use a passkey'}</h2>
${
	manage
		? `<label>Saved passkeys<select name="device"></select></label>
<label>Device name<input name="name" maxLength={80}/></label>
<label>Current password<input name="password" type="password" required autoComplete="current-password"/></label>`
		: `<label>Passkey email<input name="email" type="email" required autoComplete="username"/></label>`
}
<label>Authenticator or recovery code if enrolled<input name="mfa_code" autoComplete="one-time-code"/></label>
${
	manage
		? `<button value="register">Add passkey</button><button value="rename">Rename passkey</button><button value="remove">Remove passkey</button>
<p>To replace a device, add the new passkey before removing the old one.</p>`
		: '<button value="login">Sign in with passkey</button>'
}
<p role="status"></p>
</form>
<script defer src="/assets/passkeys.js"></script>`;
}
