// Preview unbuilt client projects without running install scripts, publishing
// branch contents, or sharing a token with the app. Only local imports and
// first-party-hosted runtime modules are supported.
(function () {
  "use strict";
  const base = "/lib/vendor/preview/";
  const packages = ["react","react-dom","react-dom/client","react/jsx-runtime","react-router-dom"];
  let runtime;
  function compile(entries, blobs, file) {
    return new Promise((resolve,reject)=>{
      const worker = new Worker("/lib/studio-source.js?v=source-1");
      const timer = setTimeout(()=>finish(null),45000);
      function finish(output) {
        clearTimeout(timer);
        worker.terminate();
        if (output) resolve(output); else reject(Error("Could not compile source"));
      }
      worker.onerror=()=>finish(null);
      worker.onmessage=async ({data})=>{
        if (!data.path) return finish(data.output);
        try { worker.postMessage({path:data.path,contents:await file(data.path)}); }
        catch (_) { finish(null); }
      };
      worker.postMessage({entries,paths:blobs});
    });
  }

  function localPath(spec, importer, blobs) {
    if (!spec || /[:\\\0]/.test(spec) || spec.startsWith("//")) throw Error("Not a project file");
    let parts = spec.startsWith("/") || spec.startsWith("@/") ? [] : importer.split("/").slice(0,-1).filter(Boolean);
    for (const part of spec.split(/[?#]/)[0].replace(/^@\//,"src/").split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!parts.length) throw Error("Not a project file");
        parts.pop();
      } else {
        if (part.startsWith(".") || part === "node_modules") throw Error("Hidden file");
        parts.push(part);
      }
    }
    const name = parts.join("/");
    const extensions = ["",".js",".jsx",".ts",".tsx",".mjs",".json","/index.js","/index.jsx","/index.ts","/index.tsx"];
    const result = extensions.map(ext=>name+ext).concat("public/"+name).find(path=>Object.hasOwn(blobs,path));
    if (!result || !/\.(?:[cm]?[jt]sx?|css|json|png|jpe?g|webp|svg|gif|ico|avif|woff2?|ttf)$/i.test(result))
      throw Error("Missing project file");
    return result;
  }

  async function build(found, read, current) {
    const html = found.files["index.html"];
    if (!html) return {};
    const doc = document.createElement("template");
    doc.innerHTML = html;
    const root = doc.content;
    const scripts = [...root.querySelectorAll("script")].filter(s=>!s.type || /^(module|(?:text|application)\/javascript)$/i.test(s.type));
    const links = [...root.querySelectorAll('link[rel="stylesheet"][href]')];
    const images = [...root.querySelectorAll("img[src],source[src]")];
    if (!scripts.length && !links.length && !images.length) return {html};
    const blobs = found.blobs;
    let count=0, bytes=0;
    const cache = new Map();
    function file(path) {
      if (!current()) throw Error("Selection changed");
      const blob = blobs[path];
      if (!cache.has(path)) {
        if (!blob || !Number.isSafeInteger(blob.size) || blob.size<0 || blob.size>2000000 ||
            ++count>180 || (bytes+=blob.size)>8000000) throw Error("Preview size limit");
        cache.set(path,read(blob.sha));
      }
      return cache.get(path);
    }
    const entries = [];
    for (const link of links) {
      const ref = link.getAttribute("href");
      if (!/^(?:https?:)?\/\//i.test(ref)) entries.push("import "+JSON.stringify("./"+localPath(ref,"",blobs))+";");
    }
    for (const script of scripts) {
      const ref = script.getAttribute("src");
      if (ref) {
        if (!/^(?:https?:)?\/\//i.test(ref)) entries.push("import "+JSON.stringify("./"+localPath(ref,"",blobs))+";");
      } else entries.push(script.textContent);
    }
    root.querySelectorAll("script,link,base,meta,iframe,object,embed,noscript").forEach(node=>node.remove());
    for (const image of images) {
      const src=image.getAttribute("src");
      if (src.startsWith("data:")) continue;
      image.removeAttribute("src");
      if (/^(?:https?:)?\/\//i.test(src)) continue;
      const path=localPath(src,"",blobs);
      if (!/\.(png|jpe?g|webp|svg|gif|ico|avif)$/i.test(path)) continue;
      const data=await file(path);
      const mime=path.split(".").pop().replace("svg","svg+xml").replace(/^jpg$/,"jpeg");
      let raw="";
      for(let i=0;i<data.length;i+=8192) raw+=String.fromCharCode(...data.subarray(i,i+8192));
      image.setAttribute("src","data:image/"+mime+";base64,"+btoa(raw));
    }
    let js="",css="";
    if (entries.length) {
      const result = await compile(entries,blobs,file);
      js=result.js;
      css=result.css;
      const needsRuntime=result.needsRuntime;
      if (needsRuntime) {
        runtime ||= fetch(base+"runtime.js").then(res=>{
          if (!res.ok) throw Error("Missing preview runtime");
          return res.text();
        });
        js=await runtime+"\n"+js;
      }
    }
    const nonce=crypto.randomUUID();
    // srcdoc must remain opaque. Do not insert repository markup into Studio.
    const policy="default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
    const preview='<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="'+policy+'"><meta name="referrer" content="no-referrer">'+
      "<style>"+css.replace(/<\/style/gi,"<\\/style")+"</style>"+doc.innerHTML+
      '<script nonce="'+nonce+'">'+js.replace(/<\/script/gi,"<\\/script")+"</script>";
    return {preview};
  }
  if (typeof window !== "undefined") {
    window.NativizeSource={build};
    return;
  }
  // Only this same-origin worker loads WASM. It receives no credentials,
  // and only requests files resolved against the selected commit's tree.
  self.onmessage = async ({data:{entries,paths}}) => {
    try {
      importScripts(base+"compiler.js");
      await self.esbuild.initialize({wasmURL:base+"compiler.wasm",worker:false});
      const pending=new Map();
      self.onmessage=({data:{path,contents}})=>pending.get(path)?.(contents);
      function file(path) {
        return new Promise(resolve=>{pending.set(path,resolve);self.postMessage({path});});
      }
      let js="",css="",needsRuntime=false;
      const result=await self.esbuild.build({
        stdin:{contents:entries.join("\n"),loader:"jsx",sourcefile:"entry.jsx",resolveDir:"/"},
        bundle:true,format:"iife",write:false,outfile:"/app.js",logLevel:"silent",
        jsx:"automatic",target:"es2020",minify:true,legalComments:"none",
        define:{"import.meta.env":JSON.stringify({BASE_URL:"/",MODE:"production",PROD:true,DEV:false})},
        plugins:[{name:"project",setup(api) {
          api.onResolve({filter:/.*/},args=>{
            if (packages.includes(args.path)) {
              needsRuntime=true;
              return {path:args.path,external:true};
            }
            if (!/^(?:[./]|@\/)/.test(args.path) && args.kind!=="url-token" && args.kind!=="import-rule")
              throw Error("Unsupported dependency");
            return {path:localPath(args.path,args.importer,paths),namespace:"project"};
          });
          api.onLoad({filter:/.*/,namespace:"project"},async args=>{
            const ext=args.path.split(".").pop().toLowerCase();
            const loader=({js:"jsx",mjs:"js",cjs:"js",jsx:"jsx",ts:"ts",mts:"ts",tsx:"tsx",css:"css",json:"json"})[ext] || "dataurl";
            return {contents:await file(args.path),loader};
          });
        }}]
      });
      for (const output of result.outputFiles) {
        if (output.path.endsWith(".css")) css=output.text;
        if (output.path.endsWith(".js")) js=output.text;
      }
      self.postMessage({output:{js,css,needsRuntime}});
    } catch (_) { self.postMessage({output:null}); }
  };
})();
