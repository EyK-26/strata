/** Served to the account pages; plain browser JavaScript, so it needs no build step. */
export const passkeyBrowserScript = `const panel = document.querySelector("[data-passkeys]");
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
