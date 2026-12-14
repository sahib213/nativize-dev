(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NativizePhone = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const keys = ["keyboard","androidInsets","recovery","offline","androidBack","swipe","auth","links","pushTap","external"];
  function clean(input) {
    const data = input || {}, out = {};
    for (const k of keys) if (data[k] === true) out[k] = true;
    if (out.auth || out.links) {
      const host = String(data.host || "").trim().toLowerCase();
      if (host.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) out.host = host;
      const team = String(data.team || "").trim().toUpperCase();
      if (/^[A-Z0-9]{10}$/.test(team)) out.team = team;
      const sha = String(data.fingerprint || "").trim().replace(/:/g,"").toUpperCase();
      if (/^[0-9A-F]{64}$/.test(sha)) out.fingerprint = sha.match(/../g).join(":");
    }
    return out;
  }

  function normalize(input, platforms, enablePush) {
    const p = clean(input);
    const ios = platforms.includes("ios"), android = platforms.includes("android");
    if (!ios) { delete p.swipe; delete p.team; }
    if (!android) { delete p.androidBack; delete p.androidInsets; delete p.fingerprint; }
    if (p.pushTap && !enablePush) throw Error("Turn on push notifications in Native features first.");
    if (p.links || p.auth) {
      if (!p.host) throw Error("Enter the website domain without https:// or a path.");
      if (ios && !p.team) throw Error("Enter your 10-character Apple team ID.");
      if (android && !p.fingerprint) throw Error("Enter the SHA-256 fingerprint of your Android signing certificate.");
    }
    return p;
  }

  // Serialized into the kit, after cap sync. Only edit the native copies of web assets.
  function patch(fs, exec, p, platforms) {
    const read = file => fs.readFileSync(file, "utf8");
    const write = (file, body) => fs.writeFileSync(file, body);
    const selected = process.argv[2];
    const links = p.auth || p.links;
    const iosDir = "ios/App/App/";
    const androidDir = "android/app/src/main/";
    const marker = "nativize-phone.js";
    function install(platform) {
      const dir = platform === "ios" ? iosDir + "public/" : androidDir + "assets/public/";
      const html = dir + "index.html";
      let page = read(html);
      if (!/<head\b[^>]*>/i.test(page)) {
        page = page.replace(/^(\s*(?:<!doctype[^>]*>\s*)?(?:<html\b[^>]*>\s*)?)/i, "$1<head></head>");
      }
      if (platform === "android" && p.androidInsets) {
        const viewport = /<meta\b[^>]*\bname\s*=\s*["']viewport["'][^>]*>/i;
        if (viewport.test(page)) {
          page = page.replace(viewport, tag => tag.replace(/viewport-fit\s*=\s*cover/ig,"viewport-fit=contain"));
        } else {
          page = page.replace(/<head\b[^>]*>/i, '$&<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=contain">');
        }
        const config = androidDir+"assets/capacitor.config.json";
        if (fs.existsSync(config)) {
          const data = JSON.parse(read(config));
          data.plugins ||= {};
          data.plugins.SystemBars = {...data.plugins.SystemBars, insetsHandling:"native", initialViewportFitValueHint:"contain"};
          write(config, JSON.stringify(data,null,2));
        }
      }
      const tag = '<script defer src="/nativize-phone.js"></script>';
      if (!page.includes(tag)) {
        if (fs.existsSync(dir+marker)) throw Error("Your app already has a nativize-phone.js file.");
        page = page.replace(/<head\b[^>]*>/i, "$&"+tag);
      }
      write(dir+marker,read("nativize-phone-runtime.js"));
      write(html,page);
    }
    function androidLinks() {
      const file = androidDir+"AndroidManifest.xml";
      let xml = read(file);
      const main = /<activity\b[^>]*android:name="[^"]*\.MainActivity"[^>]*>[\s\S]*?<\/activity>/g;
      if (xml.match(main)?.length !== 1) throw Error("Phone links need a standard Android MainActivity.");
      const block = '<intent-filter android:autoVerify="true">\n'+
        '<action android:name="android.intent.action.VIEW"/>\n'+
        '<category android:name="android.intent.category.DEFAULT"/>\n'+
        '<category android:name="android.intent.category.BROWSABLE"/>\n'+
        '<data android:scheme="https" android:host="'+p.host+'"/>\n'+
        (p.auth ? '<data android:path="/auth/callback"/>\n' : "")+
        (p.links ? '<data android:pathPrefix="/app/"/>\n' : "")+
        '</intent-filter>';
      if (xml.includes(block)) return;
      if (xml.includes('android:host="'+p.host+'"')) throw Error("This domain is already configured in AndroidManifest.xml.");
      write(file,xml.replace(main,m => m.replace("</activity>",block+"\n</activity>")));
    }
    function iosLinks() {
      const file = "ios/App/App.xcodeproj/project.pbxproj";
      let project = read(file);
      const key = "CODE_SIGN_ENTITLEMENTS = App/App.entitlements;";
      const bundle = /PRODUCT_BUNDLE_IDENTIFIER\s*=[^;]+;/g;
      if (project.match(bundle)?.length !== 2) throw Error("Phone links need standard Debug and Release bundle settings.");
      if (/CODE_SIGN_ENTITLEMENTS\s*=/.test(project)) {
        const settings = project.match(/CODE_SIGN_ENTITLEMENTS\s*=[^;]*;/g) || [];
        if (settings.some(line=>line!==key)) throw Error("Use your existing custom iOS entitlements to add associated domains.");
        if (settings.length !== 2) throw Error("Configure App/App.entitlements for both Debug and Release before enabling phone links.");
      } else {
        project = project.replace(bundle,key+"\n\t\t\t\t$&");
      }
      const ent = iosDir+"App.entitlements";
      const plist = (...args) => exec("plutil",args,{encoding:"utf8"});
      const data = fs.existsSync(ent) ? JSON.parse(plist("-convert","json","-o","-",ent)) : {};
      const domains = data["com.apple.developer.associated-domains"] ||= [];
      if (!domains.includes("applinks:"+p.host)) domains.push("applinks:"+p.host);
      const xml = exec("plutil",["-convert","xml1","-o","-","-"],{input:JSON.stringify(data)});
      write(ent,xml);
      write(file,project);
    }
    function swipe() {
      const file = iosDir+"Base.lproj/Main.storyboard", delegate = iosDir+"AppDelegate.swift";
      const view = read(file), swift = read(delegate);
      const stock = /customClass="CAPBridgeViewController"\s+customModule="Capacitor"/g;
      const target = 'customClass="NativizeSwipeController"';
      const code = "\nimport WebKit\n@objc(NativizeSwipeController)\nfinal class NativizeSwipeController: CAPBridgeViewController {\n    override func capacitorDidLoad() {\n        super.capacitorDidLoad()\n        webView?.allowsBackForwardNavigationGestures = true\n    }\n}\n";
      if (view.includes(target) && swift.includes(code)) return;
      if (view.includes('customClass="NativizeSafeAreaController"') && swift.includes("allowsBackForwardNavigationGestures = true")) return;
      if (view.match(stock)?.length !== 1 || swift.includes("class NativizeSwipeController")) throw Error("A custom iOS controller is already managing navigation. Turn off iPhone swipe-back.");
      write(delegate,swift+code);
      write(file,view.replace(stock,target));
    }
    const targets = platforms.filter(platform => !selected || selected === platform);
    // Check every selected platform before writing any native files.
    for (const platform of targets) {
      const config = (platform === "ios" ? iosDir : androidDir+"assets/")+"capacitor.config.json";
      if (fs.existsSync(config) && JSON.parse(read(config)).server?.url !== undefined) {
        throw Error("Phone behavior requires packaged assets. Remove server.url from the "+platform+" Capacitor configuration and sync again.");
      }
    }
    for (const platform of targets) {
      if (platform === "android" && links) androidLinks();
      if (platform === "ios" && links) iosLinks();
      if (platform === "ios" && p.swipe) swipe();
      install(platform);
    }
  }
  function files(c) {
    const p = c.phone, result = {};
    const runtime = typeof module === "object" && module.exports ? require("./phone-runtime") : window.NativizePhoneRuntime;
    const platforms = c.platforms.filter(name => name === "ios" || name === "android");
    const {team, fingerprint, ...options} = p;
    const json = value => JSON.stringify(value, null, 2);
    result["nativize-phone-runtime.js"] = "("+runtime.toString()+")("+json(options)+");\n";
    result["nativize-phone.mjs"] = 'import fs from "node:fs";\nimport {execFileSync} from "node:child_process";\n('+
      patch.toString()+")(fs,execFileSync,"+json(options)+","+json(platforms)+");\n";
    const guide = ["# Phone behavior", "", "Applies to native builds only. After a manual cap sync, rerun node nativize-phone.mjs (optionally pass ios or android). Test on signed devices before releasing."];
    if (p.links || p.auth) {
      const paths = [];
      if (p.auth) paths.push("/auth/callback");
      if (p.links) paths.push("/app/*");
      if (team) result["nativize-domain/apple-app-site-association"] = json({applinks:{apps:[],details:[{appID:team+"."+c.appId,paths}]}});
      if (fingerprint) result["nativize-domain/assetlinks.json"] = json([{relation:["delegate_permission/common.handle_all_urls"],target:{namespace:"android_app",package_name:c.appId,sha256_cert_fingerprints:[fingerprint]}}]);
      guide.push("", "## Link setup required", "Merge the files in nativize-domain with any existing associations. Serve each at https://"+p.host+"/.well-known/ using application/json, with no redirects. Enable Associated Domains on the Apple App ID for iOS. For Play use the app signing certificate, not the upload key. Install a signed build and test "+paths.join(" and ")+" both closed and open.");
    }
    if (p.auth) guide.push("", "Allow https://"+p.host+"/auth/callback in your auth service and request that exact redirect from the native app. Your local /auth/callback page must validate state, exchange the PKCE code and clear the URL. This does not configure your provider or create sessions.");
    if (p.pushTap) guide.push("", "Finish Firebase device registration and send a notification with data.path set to a local path like /messages/42. Test with the app closed and open.");
    if (p.androidBack) guide.push("", "Use only one Back handler. Disable this option for custom backButton handlers. Apps may preventDefault on nativize:back to handle a custom modal.");
    if (p.recovery || p.offline) guide.push("", "Listen for nativize:retry and preventDefault to handle retry in the app.");
    if (p.swipe) guide.push("", "Use browser history routing. Turn swipe-back off for apps with their own swipe gesture.");
    result["PHONE-BEHAVIOR.md"] = guide.join("\n")+"\n";
    return result;
  }
  return {keys, clean, normalize, files};
});
