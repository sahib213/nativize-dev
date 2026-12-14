(function () {
  "use strict";
  const $ = id => document.getElementById(id);
  const groups = [
    ["Layout", "iphone", [
      ["keyboard","Keep typing in view","Reveal fields hidden by the keyboard."],
      ["androidInsets","Android safe areas","Keep controls clear of system bars.","android"]]],
    ["Navigation","arrow-left",[
      ["swipe","iPhone swipe-back","Go back with a swipe from the edge.","ios"],
      ["androidBack","Android Back","Close dialogs before leaving a page.","android"],
      ["external","External links","Open websites, email and calls outside the app."]]],
    ["Recovery","refresh",[
      ["offline","Offline notice","Show a retry option when the connection drops."],
      ["recovery","Blank screen recovery","Offer a restart if the app opens empty."]]],
    ["Links & sign-in","link",[
      ["pushTap","Notification destinations","Open the page in the notification’s data.path."],
      ["auth","Return after sign-in","Send a login code to /auth/callback."],
      ["links","Verified app links","Open your site’s /app/ links in the app."]]]
  ];
  const rows = groups.flatMap(g=>g[2]);
  const names = settings => rows.filter(([key])=>settings[key]).map(row=>row[1]);
  function mount(get,save) {
    const drawer=$("studioToolsDrawer"), directory=drawer.querySelector(".studio-drawer-scroll");
    const title=$("studioDrawerTitle"), entry=$("phoneOpen");
    const panel=document.createElement("form");
    panel.className="phone-panel";
    panel.hidden=true;
    // All markup here is static. Repository and domain values are assigned as text.
    panel.innerHTML = `<div class="phone-scroll">
      <div class="phone-preset">
        <p class="phone-intro"></p>
        <button type="button" id="phoneRecommend" class="workbench-button">Use recommended settings</button>
        <button type="button" id="phoneReset" class="workbench-text" hidden>Turn all off</button>
      </div>
      ${groups.map(([heading,icon,items],i)=>`<details>
        <summary id="phone-${["layout","navigation","recovery-section","advanced"][i]}">
          <svg class="ic" aria-hidden="true"><use href="/assets/tabler/studio.svg#${icon}"></use></svg>
          <span>${heading}<small></small></span>
          <svg class="ic" aria-hidden="true"><use href="/assets/tabler/studio.svg#chevron-right"></use></svg>
        </summary>
        <fieldset><legend class="workbench-visually-hidden">${heading} options</legend>
        ${items.map(([id,name,description])=>`<label class="phone-row">
          <span>${name}<small id="desc-${id}">${description}</small></span>
          <input type="checkbox" role="switch" aria-label="${name}" aria-describedby="desc-${id}" id="phone-${id}">
        </label>`).join("")}
        </fieldset>${i===groups.length-1?"":"</details>"}`).join("")}
      <section class="phone-domain" hidden>
        <label>Website domain<input id="phone-host" placeholder="app.example.com" maxlength="253" spellcheck="false"></label>
        <label>Apple team ID<input id="phone-team" maxlength="10" placeholder="10 characters"></label>
        <label>Android signing certificate<input id="phone-fingerprint" maxlength="95" placeholder="SHA-256 fingerprint"></label>
        <p>Publish the files from nativize-domain under /.well-known/ on this site. Follow PHONE-BEHAVIOR.md and test a signed build.</p>
        <p id="phone-auth-help">Your sign-in provider must allow this HTTPS callback. Your app must handle the login code.</p>
      </section></details>
    </div>
    <footer><p role="alert" hidden></p><div><output aria-live="polite"></output>
      <button class="workbench-button workbench-primary" id="phoneSave" type="submit">Save for next build</button>
    </div></footer>`;
    const back=document.createElement("button");
    back.type="button"; back.className="workbench-icon"; back.hidden=true;
    back.setAttribute("aria-label","Back to tools");
    back.innerHTML='<svg class="ic" aria-hidden="true"><use href="/assets/tabler/studio.svg#arrow-left"></use></svg>';
    title.before(back);
    drawer.append(panel);
    const error=panel.querySelector("[role=alert]");
    const field=key=>$("phone-"+key);
    const fields=["host","team","fingerprint"];
    let state;
    function close(focus) {
      directory.hidden=false; panel.hidden=back.hidden=true;
      title.textContent="Tools";
      if (focus) entry.focus();
    }
    function read(){
      const out={};
      for(const [key] of rows) if (field(key).checked && !field(key).disabled) out[key]=true;
      if(out.auth || out.links) for(const key of fields) out[key]=field(key).value;
      return out;
    }
    function update(){
      const p=read();
      panel.querySelector("output").textContent=names(p).length+" selected";
      $("phoneReset").hidden=!names(p).length;
      panel.querySelectorAll("details").forEach((section,i)=>{
        const enabled=groups[i][2].filter(([k])=>p[k]).map(row=>row[1]);
        section.querySelector("small").textContent=enabled.join(", ") || ["Keyboard and screen edges","Swipes, Back and external links","Offline and blank screens","Notifications, login and app links"][i];
        section.classList.toggle("has-selection",!!enabled.length);
      });
      const preset=["keyboard","androidInsets","offline","recovery"].every(key=>field(key).checked || field(key).disabled);
      $("phoneRecommend").textContent=state.ready && preset?"✓ Recommended settings selected":"Use recommended settings";
      $("phoneRecommend").disabled=!state.ready || preset;
      panel.querySelector(".phone-domain").hidden=!(p.links || p.auth);
      $("phone-auth-help").hidden=!p.auth;
      error.hidden=true;
    }
    function open(){
      state=get();
      directory.hidden=true; panel.hidden=back.hidden=false;
      title.textContent="Phone behavior";
      const ready=state.ready;
      $("phoneRecommend").disabled=!ready;
      panel.querySelector(".phone-intro").textContent=ready ?
        "Keep typing visible" + (state.platforms.includes("android") ? ", avoid Android screen edges," : "") + " and help users recover if the app goes offline or opens blank." : "Choose a GitHub project to customize its next build.";
      panel.querySelectorAll("details").forEach(section=>section.open=false);
      for(const [key,,description,platform] of rows){
        const missing=platform && !state.platforms.includes(platform);
        const push=key==="pushTap" && !state.push;
        field(key).disabled=!ready || missing || push;
        field(key).checked=!!state.phone[key] && !field(key).disabled;
        $("desc-"+key).textContent=missing ? "Select "+(platform==="ios"?"iOS":"Android")+" in Project first." : push ? "Turn on push in Native settings first." : description;
      }
      fields.forEach(key=>field(key).value=state.phone[key]||"");
      field("team").parentNode.hidden=!state.platforms.includes("ios");
      field("fingerprint").parentNode.hidden=!state.platforms.includes("android");
      $("phoneSave").disabled=!ready;
      update();
      panel.querySelector(".phone-scroll").scrollTop=0;
      back.focus();
    }
    entry.onclick=open;
    $("phoneReset").onclick=()=>{
      for(const [key] of rows) field(key).checked=false;
      update();
      $("phoneRecommend").focus();
    };
    $("phoneRecommend").onclick=()=>{
      for(const key of ["keyboard","androidInsets","offline","recovery"]) if(!field(key).disabled) field(key).checked=true;
      update();
    };
    back.onclick=()=>close(true);
    panel.oninput=update;
    panel.onsubmit=e=>{
      e.preventDefault();
      const now=get();
      if(!now.ready || now.repo!==state.repo) return close(true);
      try {
        const p=NativizePhone.normalize(read(),now.platforms,now.push);
        save(p);
        close(true);
      } catch(e) {
        panel.querySelector(".phone-domain").closest("details").open=true;
        error.textContent=e.message; error.hidden=false;
        field(/team/.test(e.message)?"team":/SHA/.test(e.message)?"fingerprint":"host").focus();
      }
    };
    return {close,refresh(){
      const current=get(), count=names(current.phone).length;
      $("phoneSummary").textContent=count?count+" selected for the next build":"Layout, navigation and recovery";
      if(!panel.hidden && (current.repo!==state.repo || current.ready!==state.ready || current.push!==state.push || String(current.platforms)!==String(state.platforms))) open();
    }};
  }
  window.NativizePhonePanel={mount,names};
})();
