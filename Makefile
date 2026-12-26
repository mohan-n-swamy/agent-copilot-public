.PHONY: start

start: .env node_modules/.deps
	npm run configure:manifest
	@node -e 'const {spawn}=require("node:child_process"),p=process.env.SMOKE_PORT||"18915",c=spawn("./node_modules/.bin/tsx",["src/server/index.ts"],{env:{...process.env,PORT:p},stdio:["ignore","pipe","pipe"],detached:true});let e="";c.stderr.on("data",d=>e+=d);const k=()=>{try{process.kill(-c.pid,"SIGTERM")}catch{}};const end=Date.now()+15000;(async()=>{while(Date.now()<end){if(c.exitCode!==null){process.stderr.write(e);process.exit(c.exitCode||1)}try{const r=await fetch("http://127.0.0.1:"+p+"/health");if(r.ok){console.log("Health check:",await r.text());k();process.exit(0)}}catch{}await new Promise(r=>setTimeout(r,250))}k();process.stderr.write(e||"Server health check timed out\n");process.exit(1)})()'
	CI=1 npm test

.env:
	cp .env.example .env

node_modules/.deps: package.json package-lock.json
	CI=1 PUPPETEER_SKIP_DOWNLOAD=1 npm_config_cache=$(CURDIR)/.npm-cache npm_config_update_notifier=false npm install --no-audit --no-fund
	touch $@
