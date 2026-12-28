import { API_PREFIX } from '#core/http/apiPrefix';
import { visitorText } from '#core/language/language';
import type { FrameworkText } from '#core/language/translate';

/** What the panel says, by the name the script knows it by. */
const WORDS: Readonly<Record<string, FrameworkText>> = {
	manageTitle: 'Manage passkeys',
	useTitle: 'Use a passkey',
	saved: 'Saved passkeys',
	device: 'Device name',
	password: 'Current password, if configured',
	email: 'Passkey email',
	code: 'Authenticator or recovery code if enrolled',
	add: 'Add passkey',
	rename: 'Rename passkey',
	remove: 'Remove passkey',
	note: 'To replace a device, add the new passkey before removing the old one.',
	login: 'Sign in with passkey',
	empty: 'No passkeys saved.',
	verify: 'Verify your email before managing passkeys.',
	waiting: 'Waiting for your device…',
	failed: 'Passkey request failed. Check your credentials or use password recovery.',
};

const SCRIPT = `const panel = document.querySelector("[data-passkeys]");
if(panel && window.PublicKeyCredential?.parseCreationOptionsFromJSON && window.PublicKeyCredential.parseRequestOptionsFromJSON) {
  const endpoint = "${API_PREFIX}/auth/passkeys";
  const manage = panel.dataset.passkeys === "manage";
  // Every word is replaced by the panel's data attribute of the same name: data-title, data-add.
  const say = (name,word=name) => panel.dataset[name] ?? words[word];
  const element = (tag,properties={},...children) => {
    const node = Object.assign(document.createElement(tag),properties);
    node.append(...children);
    return node;
  };
  const control = (label,tag,properties) => element("label",{},label,element(tag,properties));
  const button = (value,label) => element("button",{value},label);
  const form = element("form",{method:"post"},
    element("h2",{id:"passkeys-title"},manage ? say("title","manageTitle") : say("title","useTitle")),
    ...(manage ? [
      control(say("saved"),"select",{name:"device"}),
      control(say("device"),"input",{type:"text",name:"name",maxLength:80}),
      control(say("password"),"input",{type:"password",name:"password",autocomplete:"current-password"}),
    ] : [control(say("email"),"input",{type:"email",name:"email",required:true,autocomplete:"username"})]),
    control(say("code"),"input",{type:"text",name:"mfa_code",autocomplete:"one-time-code"}),
    ...(manage ? [
      button("register",say("add")),
      button("rename",say("rename")),
      button("remove",say("remove")),
      element("p",{},say("note")),
    ] : [button("login",say("login"))]),
    element("p",{role:"status"}));
  form.setAttribute("aria-labelledby","passkeys-title");
  panel.append(form);
  const status = form.querySelector("[role=status]");
  const devices = form.querySelector("select");
  const field = name => form.querySelector("[name="+name+"]");
  const post = async(path,data) => {
    const {token} = await (await fetch("${API_PREFIX}/auth/csrf")).json();
    const response = await fetch(endpoint+path,{method:"POST",headers:{"Content-Type":"application/json","X-CSRF-Token":token},body:JSON.stringify(data)});
    if(response.status === 423) {
      // The confirmation page, told where the visitor was; nothing is left to show meanwhile.
      location.assign("/confirm-password?redirect="+encodeURIComponent(location.pathname+location.search));
      return new Promise(()=>{});
    }
    if(!response.ok) throw new Error("Request rejected");
    return response.json();
  };
  function show({devices:rows}){
    devices.replaceChildren(...rows.map(device=>new Option(device.name,device.id)));
    status.textContent = rows.length ? say("saved") + ": " + rows.length : say("empty");
  }
  if(manage) fetch(endpoint).then(async response=>{
    const answer = await response.json();
    if(response.ok) show(answer);
    else status.textContent = say(answer.code === "email_unverified" ? "verify" : "failed");
  }).catch(()=>{
    status.textContent = say("failed");
  });
  form.addEventListener("submit",async event=>{
    event.preventDefault();
    const action = event.submitter.value;
    status.textContent = say("waiting");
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
        form.reset();
      } else {
        const data = {email:field("email").value,mode:"session"};
        const options = await post("/login",data);
        const credential = await navigator.credentials.get({publicKey:PublicKeyCredential.parseRequestOptionsFromJSON(options)});
        await post("/login",{...data,assertion:credential.toJSON(),mfa_code});
        location.assign("/");
      }
    } catch {
      status.textContent = say("failed");
    }
  });
}
`;

/**
 * Served to the account pages; plain browser JavaScript, so it needs no build step. Its words are
 * in the language of the request.
 */
export function passkeyBrowserScript(): string {
	const words = Object.fromEntries(
		Object.entries(WORDS).map(([name, text]) => [name, visitorText(text)]),
	);

	return `const words = ${JSON.stringify(words)};\n${SCRIPT}`;
}
