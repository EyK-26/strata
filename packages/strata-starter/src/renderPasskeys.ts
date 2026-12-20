import type { RenderedHttpFeature } from './controllerActions.ts';
import type { StarterFeaturePlan } from './featurePlan.ts';

export function renderPasskeys({ decisions: d }: StarterFeaturePlan): RenderedHttpFeature {
	const controller = `import * as protocol from "@simplewebauthn/server";
import { passkeyAccount } from "@getstrata/bootstrap/auth/passkeys";
import type { AppRouteDeclarations, ModuleRouteContext } from "@getstrata/bootstrap/contracts";
import type { BusinessRequestPorts } from "@getstrata/bootstrap/persistenceContracts";
import { privateJsonResponse } from "@getstrata/core/http/response";
import { STARTER_AUTH_SERVICES } from "../../bootstrap/auth.ts";
import type { StarterAuthUserRecord } from "../../bootstrap/authDirectory.ts";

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

export function passkeyRoutes({kernel,dependencies}: ModuleRouteContext): AppRouteDeclarations {
  const services = dependencies.container.resolve(STARTER_AUTH_SERVICES);
  const origin = new URL(services.config.appUrl).origin;
  const originParameter = { in: "header", name: "Origin", required: true, description: "The application origin.", schema: { type: "string", format: "uri" } } as const;
  const denied = { description: "Passkey request denied" };
  const protocolObject = { type: "object", additionalProperties: true };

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
        return services.workflows.withAccount(ports, Number(id), async(record,child)=>{
          const keys = record && record.auth_version === authVersion && account(child,record);
          if(!keys) return deny();
          return privateJsonResponse({devices:await keys.devices()});
        });
      },{auth:"required",identity:true,workspace:"account"${d.cookie ? '' : ',token:"identity"'},openApi:{
        summary:"List enrolled passkeys",
        credentialSources:[${d.cookie ? '"session"' : '"bearer"'}],
        responses:{200:{description:"Passkey devices",content:{"application/json":{schema:{
          type:"object",properties:{devices:{type:"array",items:protocolObject}},required:["devices"],
        }}}},422:denied},
      }}),
      POST:kernel.route(async(request,ports)=>{
        const {user,credentialSource} = await ports.auth.resolveWithSource(request);
        if(!user || ${d.cookie ? 'credentialSource !== "session"' : 'credentialSource !== "bearer" || user.tokenId === undefined'}) return deny();
        const {id,authVersion}=user;
        const body = await input(request);
        if(!body) return deny();
        if(body.action === "options"){
          return services.workflows.withAccount(ports, Number(id),async(record,child)=>{
            const keys = record && record.auth_version === authVersion && account(child,record);
            return keys ? privateJsonResponse(await keys.begin("register")) : deny();
          });
        }
        async function applyMutation(child:BusinessRequestPorts,record:StarterAuthUserRecord,input:Input){
          const keys = account(child,record);
          if(!keys) return deny();
          const name = typeof input.name === "string" ? input.name.trim() : "";
          if(input.action !== "remove" && (!name || name.length>80 || /[\\p{Cc}]/u.test(name))) return deny();
          if(input.action === "register" && input.registration){
            if(!await keys.register(input.registration,name)) return deny();
          } else if(input.action === "rename" && typeof input.id === "string"){
            if(!await keys.rename(input.id,name)) return deny();
          } else if(input.action === "remove" && typeof input.id === "string"){
            if(!await keys.remove(input.id)) return deny();
          } else return deny();
          return privateJsonResponse({devices:await keys.devices()});
        }

        const {password} = body;
        const candidate = await services.accounts.directory(ports).findByIdOrThrow(Number(id));
        if(!candidate.email) return deny();
        const refused = await services.credentialAdmission(request,candidate.email);
        if(refused) return refused;
        ${
					d.cookie
						? `if(!candidate.password && services.workflows.hasFreshConfirmation(request,user)){
          return services.workflows.withAccount(ports,Number(id),async(record,child)=>
            record && !record.password && record.auth_version === authVersion
              ? applyMutation(child,record,body) : deny());
        }`
						: ''
				}
        if(typeof password !== "string" || !password) return deny();
        return services.workflows.withPasswordAccount(ports,candidate.email,password,async(record,child,verification)=>{
          if(!record || record.id !== Number(id) || record.auth_version !== authVersion) return deny();
          const result = await services.workflows.authenticatePassword(child,record,password,body.mfa_code,verification);
          return result.ok ? applyMutation(child,record,body) : deny();
        });
      },{auth:"required",identity:true,workspace:"account"${d.cookie ? '' : ',token:"identity"'},openApi:{
        summary:"Manage enrolled passkeys",
        credentialSources:[${d.cookie ? '"session"' : '"bearer"'}],
        description:${JSON.stringify(d.cookie ? 'Mutations require a password, or a fresh confirmation for a passwordless session.' : 'Mutations require the current password.')},
        parameters:[originParameter],
        requestBody:{required:true,content:{"application/json":{schema:{
          oneOf:[{type:"object",properties:{action:{const:"options"}},required:["action"]},
          ...[
            {action:"register",fields:{registration:protocolObject,name:{type:"string",maxLength:80}},required:["registration","name"]},
            {action:"rename",fields:{id:{type:"string",pattern:"^[a-zA-Z0-9_-]{1,1364}$"},name:{type:"string",maxLength:80}},required:["id","name"]},
            {action:"remove",fields:{id:{type:"string",pattern:"^[a-zA-Z0-9_-]{1,1364}$"}},required:["id"]},
          ].map(command=>({
            type:"object",properties:{action:{const:command.action},password:{type:"string"},mfa_code:{type:"string"},...command.fields},
            required:["action",...command.required${d.cookie ? '' : ', "password"'}],
          }))],
        }}}},
        responses:{200:{description:"WebAuthn creation options or updated passkey devices",content:{"application/json":{schema:protocolObject}}},422:denied,429:{description:"Too many confirmation attempts"}},
      }})
    },
    "/api/v1/auth/passkeys/login":{
      POST:kernel.route(async(request,ports)=>{
        if(services.config.enterpriseSsoRequired(ports.established.tenant.id)) return deny();
        const body = await input(request);
        if(!body || typeof body.email !== "string") return deny();
        const email = body.email.trim().toLowerCase();
        if(!email || !email.includes("@") || email.length > 254 || /[\\p{Cc}]/u.test(email)) return deny();
        const { mode,assertion } = body;
        if(${[...(d.cookie ? ['mode !== "session"'] : []), ...(d.token ? ['mode !== "token"'] : [])].join(' && ')}) return deny();
        const refused = await services.credentialAdmission(request,email);
        if(refused) return refused;
        const candidate = await services.accounts.directory(ports).findByEmail(email);
        async function unknownAccount(){
          if(assertion) return deny();
          return privateJsonResponse(await protocol.generateAuthenticationOptions({rpID:new URL(origin).hostname,userVerification:"required"}));
        }
        if(!candidate) return unknownAccount();
        return services.workflows.withAccount(ports, candidate.id,async(record,child)=>{
          if(!record || record.email !== email) return unknownAccount();
          const keys = account(child,record);
          if(!keys) return unknownAccount();
          if(!assertion) return privateJsonResponse(await keys.begin(mode));
          if(!await keys.authenticate(mode,assertion)) return deny();
          const mfa = services.workflows.checkSecondFactor(record,body.mfa_code);
          if(!mfa.ok) return deny();
          await services.workflows.persistSecondFactor(child,record,mfa);
          ${
						d.cookie
							? `if(mode==="session"){
            const setCookie = await services.workflows.startSession(child,request,record);
            const response = privateJsonResponse({ok:true});
            response.headers.append("set-cookie",setCookie);
            services.workflows.recordSuccess(child,"login","passkey");
            return services.workflows.rotateBrowserCsrf(response);
          }`
							: ''
					}
          ${
						d.token
							? `const issued = await services.workflows.createApiToken(child,record,{name:"Passkey",abilities:[]});
          services.workflows.recordSuccess(child,"login","passkey");
          return privateJsonResponse({token:issued.token,expires_at:issued.expiresAt.toISOString()});`
							: 'return deny();'
					}
        });
      },{identity:true,workspace:"account",openApi:{
        summary:"Start or complete passkey sign-in",
        description:"Omit the WebAuthn assertion to request authentication options.",
        parameters:[originParameter],
        requestBody:{required:true,content:{"application/json":{schema:{
          type:"object",properties:{
            email:{type:"string",maxLength:254},
            mode:{enum:${JSON.stringify([...(d.cookie ? ['session'] : []), ...(d.token ? ['token'] : [])])}},
            assertion:protocolObject,mfa_code:{type:"string"},
          },required:["email","mode"],
        }}}},
        responses:{200:{description:"WebAuthn authentication options or the issued credential",content:{"application/json":{schema:protocolObject}}},422:denied,429:{description:"Too many authentication attempts"}},
      }})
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
<label>Current password, if configured<input name="password" type="password" autoComplete="current-password"/></label>`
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
