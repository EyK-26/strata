/** Served to the account pages; plain browser JavaScript, so it needs no build step. */
export const passkeyBrowserScript = `const panel = document.querySelector("[data-passkeys]");
if(panel && window.PublicKeyCredential?.parseCreationOptionsFromJSON && window.PublicKeyCredential.parseRequestOptionsFromJSON) {
  const endpoint = "/api/v1/auth/passkeys";
  const manage = panel.dataset.passkeys === "manage";
  // Every word is replaced by the panel's data attribute of the same name: data-title, data-add.
  const say = (name,fallback) => panel.dataset[name] ?? fallback;
  const element = (tag,properties={},...children) => {
    const node = Object.assign(document.createElement(tag),properties);
    node.append(...children);
    return node;
  };
  const control = (label,tag,properties) => element("label",{},label,element(tag,properties));
  const button = (value,label) => element("button",{value},label);
  const form = element("form",{method:"post"},
    element("h2",{id:"passkeys-title"},manage ? say("title","Manage passkeys") : say("title","Use a passkey")),
    ...(manage ? [
      control(say("saved","Saved passkeys"),"select",{name:"device"}),
      control(say("device","Device name"),"input",{type:"text",name:"name",maxLength:80}),
      control(say("password","Current password, if configured"),"input",{type:"password",name:"password",autocomplete:"current-password"}),
    ] : [control(say("email","Passkey email"),"input",{type:"email",name:"email",required:true,autocomplete:"username"})]),
    control(say("code","Authenticator or recovery code if enrolled"),"input",{type:"text",name:"mfa_code",autocomplete:"one-time-code"}),
    ...(manage ? [
      button("register",say("add","Add passkey")),
      button("rename",say("rename","Rename passkey")),
      button("remove",say("remove","Remove passkey")),
      element("p",{},say("note","To replace a device, add the new passkey before removing the old one.")),
    ] : [button("login",say("login","Sign in with passkey"))]),
    element("p",{role:"status"}));
  form.setAttribute("aria-labelledby","passkeys-title");
  panel.append(form);
  const status = form.querySelector("[role=status]");
  const devices = form.querySelector("select");
  const field = name => form.querySelector("[name="+name+"]");
  const post = async(path,data) => {
    const {token} = await (await fetch("/api/v1/auth/csrf")).json();
    const response = await fetch(endpoint+path,{method:"POST",headers:{"Content-Type":"application/json","X-CSRF-Token":token},body:JSON.stringify(data)});
    if(!response.ok) throw new Error("Request rejected");
    return response.json();
  };
  function show({devices:rows}){
    devices.replaceChildren(...rows.map(device=>new Option(device.name,device.id)));
    status.textContent = rows.length ? say("saved","Saved passkeys") + ": " + rows.length : say("empty","No passkeys saved.");
  }
  if(manage) fetch(endpoint).then(response=>response.json()).then(show).catch(()=>{
    status.textContent = say("verify","Verify your email before managing passkeys.");
  });
  form.addEventListener("submit",async event=>{
    event.preventDefault();
    const action = event.submitter.value;
    status.textContent = say("waiting","Waiting for your device…");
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
      status.textContent = say("failed","Passkey request failed. Check your credentials or use password recovery.");
    }
  });
}
`;
