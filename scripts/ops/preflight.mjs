import {buildServer,loadEnv} from '../../server/src/server.js';
loadEnv();let result;
try{if(process.env.NODE_ENV!=='production')throw new Error('Release preflight requires NODE_ENV=production.');result=await buildServer({env:process.env});console.log(JSON.stringify({ready:true}));}
catch(error){console.error(JSON.stringify({ready:false,error:error.code||error.message}));process.exitCode=1;}
finally{await result?.app.close();await result?.pool.end();}
