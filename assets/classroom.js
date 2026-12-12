
"use strict";
const $=id=>document.getElementById(id);
const rtc=window.LivekitClient;
if(window.pdfjsLib)pdfjsLib.GlobalWorkerOptions.workerSrc="https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
let socket=null,mediaRoom=null,roomId="",myId="",sessionKey="",myName="",isTeacher=false,canPublish=false,leaving=false;
let micOn=false,cameraOn=false,screenOn=false,presentationVisible=true,chatCooldown=0,chatTimer=null,toastTimer=null,joinTimer=null,anonymousQuestionAt=0,currentPrompt=null,anonymousQuestionCount=0;
let participants=new Map(),files=new Map(),activeFile=null,pdfDoc=null,pdfPage=1,zoom=1,activeTool="select",drawing=false,currentStroke=null,mediaObjectUrl=null,videoSyncLock=false;
let docNaturalWidth=16,docNaturalHeight=9;
let panState=null,spacePanDown=false,drawingPointerId=null;
const enc=new TextEncoder(),dec=new TextDecoder();
function toast(message){const el=$("toast");el.textContent=message;el.hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.hidden=true,3000)}
function setConnect(title,message,showCancel=false){$("connectTitle").textContent=title;$("connectMessage").textContent=message;$("connectSpinner").hidden=showCancel;$("cancelConnect").hidden=!showCancel;$("connectOverlay").hidden=false}
function hideConnect(){$("connectOverlay").hidden=true}
function triggerPageScan(){if(document.documentElement.classList.contains("low-motion"))return;const layer=$("pageScanOverlay");if(!layer)return;layer.classList.remove("run");void layer.offsetWidth;layer.classList.add("run");clearTimeout(layer._scanTimer);layer._scanTimer=setTimeout(()=>layer.classList.remove("run"),560)}
function showLobbyPage(id){triggerPageScan();document.querySelector(".landing-main").hidden=true;document.querySelectorAll(".subpage").forEach(p=>p.hidden=p.id!==id);$("lobby").scrollTo({top:0,behavior:"smooth"})}function showRoom(){triggerPageScan();$("lobby").hidden=true;$("room").hidden=false;startRobotIntro("room");}
function showLobby(){triggerPageScan();$("room").hidden=true;$("lobby").hidden=false;$("lobbyStatus").textContent="آمادهٔ شروع";document.querySelectorAll(".subpage").forEach(p=>p.hidden=true);document.querySelector(".landing-main").hidden=false;hideConnect();history.replaceState(null,"","/")}
function socketSend(payload){if(socket&&socket.readyState===WebSocket.OPEN){socket.send(JSON.stringify(payload));return true}return false}
function liveSend(payload){if(!isTeacher)return;if(payload.type==="show-board")socketSend({type:"presentation_set",presentation:{type:"board"}});else if(payload.type==="show-file")socketSend({type:"presentation_set",presentation:{type:"file",file_id:payload.file_id,kind:files.get(payload.file_id)?.kind||kindOf(files.get(payload.file_id)||{}),page:payload.page||1}});else if(payload.type==="page")socketSend({type:"presentation_set",presentation:{type:"page",page:payload.page}});if(!mediaRoom||!rtc||mediaRoom.state!==rtc.ConnectionState.Connected)return;try{mediaRoom.localParticipant.publishData(enc.encode(JSON.stringify({classroomSync:true,...payload})),{reliable:true})}catch(e){console.warn("sync",e)}}
function formatBytes(n){return n<1024?n+" B":n<1048576?(n/1024).toFixed(1)+" KB":(n/1048576).toFixed(1)+" MB"}
function formatTime(n){if(!Number.isFinite(n))return"00:00";return Math.floor(n/60).toString().padStart(2,"0")+":"+Math.floor(n%60).toString().padStart(2,"0")}
function cleanText(s){return String(s||"").replace(/[<>]/g,"")}
let creatingClass=false;
async function createClass(){
 if(creatingClass)return;
 myName=$("nameInput").value.trim();
 if(!myName){
  toast("اول نام نمایشی خود را وارد کنید.");
  $("nameInput").focus();
  return;
 }
 creatingClass=true;
 const button=$("createBtn");
 const originalLabel="＋ ساخت کلاس جدید";
 button.disabled=true;
 button.textContent="در حال ساخت...";
 $("lobbyStatus").textContent="در حال ساخت کلاس";
 try{
  const response=await fetch("/api/rooms",{method:"POST",headers:{"Accept":"application/json"}});
  const data=await response.json().catch(()=>({}));
  if(!response.ok)throw new Error(data.detail||"سرور ساخت کلاس را نپذیرفت.");
  if(!data.room_id||!data.teacher_token)throw new Error("سرور اطلاعات امن مدیریت کلاس را برنگرداند.");
  try{sessionStorage.setItem("class-teacher:"+data.room_id,data.teacher_token)}
  catch(storageError){console.warn("Teacher session storage unavailable:",storageError)}
  await enterRoom(data.room_id,data.teacher_token);
 }catch(error){
  $("lobbyStatus").textContent="آمادهٔ شروع";
  toast(error.message||"ساخت کلاس انجام نشد.");
  console.error("Create class failed:",error);
 }finally{
  creatingClass=false;
  button.disabled=false;
  button.textContent=originalLabel;
 }
}
function normalizeRoomCode(value){
 const raw=String(value||"").trim();
 if(!raw)return "";
 try{
  const parsed=new URL(raw,location.origin);
  const queryRoom=parsed.searchParams.get("room");
  if(queryRoom)return queryRoom.trim();
  const marker="/ws/";
  const markerIndex=parsed.pathname.indexOf(marker);
  if(markerIndex>=0){const roomPart=parsed.pathname.slice(markerIndex+marker.length).split("/")[0];if(roomPart)return decodeURIComponent(roomPart).trim();}
 }catch(error){}
 return raw.replace(/^[#?]room=/i,"").trim();
}
async function joinClass(){
 myName=$("nameInput").value.trim();
 const code=normalizeRoomCode($("roomInput").value);
 if(!myName){toast("اول نام نمایشی خود را وارد کنید.");$("nameInput").focus();return}
 if(!code){toast("کد کلاس را وارد کنید.");$("roomInput").focus();return}
 if(!/^[A-Za-z0-9_-]{4,40}$/.test(code)){toast("کد کلاس معتبر نیست؛ کد یا لینک دعوت را بررسی کنید.");$("roomInput").focus();return}
 $("roomInput").value=code;
 const button=$("joinBtn"),label=button.textContent;
 button.disabled=true;button.textContent="در حال ورود...";
 $("lobbyStatus").textContent="در حال اتصال به کلاس";
 try{
  await enterRoom(code);
 }catch(error){
  $("lobbyStatus").textContent="آمادهٔ شروع";
  toast(error?.message||"ورود به کلاس انجام نشد؛ اتصال سرور را بررسی کنید.");
  console.error("Class join failed:",error);
 }finally{
  button.disabled=false;button.textContent=label;
 }
}
window.createClass=createClass;
window.joinClass=joinClass;
function enterRoom(code,providedTeacherToken=""){return new Promise((resolve,reject)=>{if(socket){try{socket.close()}catch(e){}}roomId=String(code);leaving=false;myId="";sessionKey="";isTeacher=false;canPublish=false;let teacherToken=providedTeacherToken; if(!teacherToken){try{teacherToken=sessionStorage.getItem("class-teacher:"+roomId)||""}catch(storageError){console.warn("Teacher session storage unavailable:",storageError)}}setConnect("در حال ورود به کلاس...","در حال برقراری ارتباط با سرور کلاس.");$("roomTitle").textContent="کلاس "+roomId;$("roomCode").textContent=roomId;history.replaceState(null,"","/?room="+encodeURIComponent(roomId));const proto=location.protocol==="https:"?"wss:":"ws:";const query=new URLSearchParams({name:myName});if(teacherToken)query.set("teacher_token",teacherToken);const url=proto+"//"+location.host+"/ws/"+encodeURIComponent(roomId)+"?"+query.toString();let settled=false;const fail=err=>{if(settled)return;settled=true;clearTimeout(joinTimer);hideConnect();reject(err)};joinTimer=setTimeout(()=>{fail(new Error("سرور کلاس در زمان مناسب پاسخ نداد. مطمئن شو این صفحه روی همان سروری اجرا می‌شود که main.py سجاد روی آن فعال است."))},12000);socket=new WebSocket(url);socket.onopen=()=>{$("connectMessage").textContent="اتصال برقرار شد؛ در انتظار تأیید ورود..."};socket.onmessage=async ev=>{let msg;try{msg=JSON.parse(ev.data)}catch(e){return}if(msg.type==="error"){fail(new Error(msg.message||"ورود به کلاس ناموفق بود."));return}if(msg.type==="joined"&&!settled){settled=true;clearTimeout(joinTimer);try{await onJoined(msg);hideConnect();resolve(true)}catch(e){hideConnect();reject(e)}return}try{await handleSocketMessage(msg)}catch(e){console.error(e)}};socket.onerror=()=>fail(new Error("اتصال WebSocket برقرار نشد. آدرس سرور و مسیر /ws را بررسی کنید."));socket.onclose=()=>{clearTimeout(joinTimer);if(!settled){fail(new Error("ارتباط پیش از ورود به کلاس قطع شد."))}else if(!leaving){$("roleLabel").textContent="ارتباط با سرور قطع شد";$("chatState").textContent="قطع";toast("ارتباط کلاس قطع شده است.")}}})}
async function onJoined(m){myId=m.client_id;sessionKey=m.session_key;isTeacher=m.role==="teacher";canPublish=isTeacher||!!m.can_publish;showRoom();$("roleLabel").textContent=isTeacher?"مدیر کلاس":canPublish?"شرکت‌کننده":"شرکت‌کننده · فقط مشاهده";$("gallery")?.replaceChildren();$("peopleList")?.replaceChildren();$("chatList")?.replaceChildren();$("fileList")?.replaceChildren();participants.clear();files.clear();updatePermissionUI();(m.participants||[]).forEach(addParticipant);(m.chat_history||[]).forEach(renderChat);(m.files||[]).forEach(addFile);if(Array.isArray(m.board))loadStrokes(m.board);if(Array.isArray(m.board_objects)){boardObjects=m.board_objects;renderBoardObjects()}updateCounts();updatePermissionUI();if(isTeacher)await loadAttendanceReport();await connectMedia();showBlankBoard(false);if(m.active_presentation?.type==="file"&&m.active_presentation.file_id){await openFile(m.active_presentation.file_id,false,m.active_presentation.page||1)}else if(m.active_presentation?.type==="board"){showBlankBoard(false)}setPresentationVisible(m.presentation_visible!==false,false);const today=new Date().toISOString().slice(0,10);renderAttendance(m.attendance?.[today]||{});closeSidePanel();setupAudioOutputs();$("chatState").textContent="متصل";toast(isTeacher?"کلاس ساخته شد؛ شما مدیر کلاس هستید.":"به کلاس خوش آمدید.")}
async function handleSocketMessage(m){switch(m.type){case"peer_joined":addParticipant(m);updateCounts();toast((m.name||"یک نفر")+" وارد کلاس شد.");break;case"peer_left":removeParticipant(m.id);updateCounts();break;case"role_changed":{const p=participants.get(m.id)||{id:m.id,name:m.name||"کاربر"};const nextRole=m.role==="teacher"?"teacher":"student";p.role=nextRole;p.can_publish=nextRole==="teacher"||!!m.can_publish;p.permissions=m.permissions||p.permissions||{};participants.set(m.id,p);if(m.id===myId){const wasCanPublish=canPublish;isTeacher=nextRole==="teacher";canPublish=isTeacher||!!m.can_publish;$("roleLabel").textContent=isTeacher?"مدیر کلاس":canPublish?"شرکت‌کننده":"شرکت‌کننده · فقط مشاهده";updatePermissionUI();if(isTeacher)await loadAttendanceReport();if(wasCanPublish!==canPublish)await reconnectMedia();toast(isTeacher?"مدیریت کلاس به شما منتقل شد.":"دسترسی مدیریت کلاس تغییر کرد.")}renderPeople();renderGallery();break}case"media_slot_granted":if((m.id===myId||!m.id)&&!canPublish){canPublish=true;const mine=participants.get(myId);if(mine)mine.can_publish=true;updatePermissionUI();toast("امکان ارسال صدا و تصویر فعال شد.");await reconnectMedia()}break;case"chat":renderChat(m);break;case"error":toast(m.message||"خطای کلاس");if(m.code==="CHAT_COOLDOWN")startCooldown(m.retry_after||5);break;case"board_begin":case"board_point":case"board_end":case"board_clear":case"board_state":case"board_object_add":handleBoardMessage(m);break;case"file_shared":addFile(m.file);classroomFx("📁","فایل جدیدی به کلاس اضافه شد","file");toast("فایل جدیدی به کلاس اضافه شد.");break;case"board_snapshot":loadStrokes(m.board||[]);break;case"presentation_update":if(m.presentation?.type==="board"){showBlankBoard(false);classroomFx("🧑‍🏫","تخته برای کلاس باز شد","board")}else if(m.presentation?.type==="file"){await openFile(m.presentation.file_id,false,m.presentation.page||1);classroomFx("📂","محتوای جدید روی تخته قرار گرفت","file")}else if(m.presentation?.type==="page"){if(activeFile?.kind==="pdf")await renderPdfPage(m.presentation.page,false);classroomFx("📄","صفحه ارائه تغییر کرد","page")}setPresentationVisible(true,false);break;case"presentation_visibility_update":setPresentationVisible(m.visible!==false,false);break;case"permission_update":{const p=participants.get(m.id);if(p){p.permissions=m.permissions||p.permissions;p.can_publish=!!m.can_publish;renderPeople();if(m.id===myId){const before=canPublish;canPublish=p.can_publish;updatePermissionUI();if(mediaRoom){if(!p.permissions?.microphone&&micOn){await mediaRoom.localParticipant.setMicrophoneEnabled(false).catch(()=>{});micOn=false}if(!p.permissions?.camera&&cameraOn){await mediaRoom.localParticipant.setCameraEnabled(false).catch(()=>{});cameraOn=false}if(!p.permissions?.screen_share&&screenOn){await mediaRoom.localParticipant.setScreenShareEnabled(false).catch(()=>{});screenOn=false}if(!before&&canPublish)await reconnectMedia()}}}break}case"class_event":handleClassEvent(m.event,{identity:m.from});break;case"attendance_update":renderAttendance(m.records||{});break}}
function addParticipant(p){if(!p||!p.id)return;participants.set(p.id,{...participants.get(p.id),...p});renderPeople();renderGallery()}
function removeParticipant(id){participants.delete(id);const tile=document.querySelector('[data-person="'+CSS.escape(id)+'"]');if(tile)tile.remove();renderPeople();renderGallery()}
function renderPeople(){
 const list=$("peopleList");list.replaceChildren();
 const students=[...participants.values()].filter(p=>p.role!=="teacher");
 const count=participants.size;$("peopleCount").textContent=count+" نفر";
 if(!count&&!isTeacher){const empty=document.createElement("div");empty.className="people-empty";empty.textContent="هنوز کسی وارد کلاس نشده است.";list.append(empty);return}
 const labels={microphone:"میکروفون",camera:"دوربین",board_write:"نوشتن روی تخته",file_upload:"بارگذاری فایل",screen_share:"اشتراک صفحه",raise_hand:"درخواست صحبت"};
 if(isTeacher){
  const card=document.createElement("details");card.className="person-card global-permissions-card";
  const row=document.createElement("summary");row.className="person-row";
  const av=document.createElement("div");av.className="person-avatar";av.textContent="همه";
  const info=document.createElement("div");info.className="file-info";
  const name=document.createElement("div");name.className="file-title";name.textContent="اعمال برای همه";
  const role=document.createElement("div");role.className="file-meta";role.textContent="تنظیم یک‌جای دسترسی دانش‌آموزان";
  info.append(name,role);const arrow=document.createElement("span");arrow.className="person-chevron";arrow.textContent="⌄";row.append(av,info,arrow);card.append(row);
  const tools=document.createElement("div");tools.className="person-tools";
  Object.entries(labels).forEach(([key,label])=>{const l=document.createElement("label"),c=document.createElement("input");c.type="checkbox";c.checked=students.length>0&&students.every(p=>!!p.permissions?.[key]);c.disabled=!students.length;c.addEventListener("change",()=>{const targets=[...participants.values()].filter(p=>p.role!=="teacher");if(!targets.length){c.checked=false;return toast("دانش‌آموزی برای اعمال مجوز وجود ندارد.")}let failed=false;targets.forEach(p=>{if(!socketSend({type:"permission_set",target_id:p.id,permission:key,allowed:c.checked}))failed=true});if(failed)toast("ارسال بعضی از مجوزها ناموفق بود؛ اتصال کلاس را بررسی کنید.")});l.append(c,document.createTextNode(label));tools.append(l)});
  const actions=document.createElement("div");actions.className="attendance-tools";
  const allOn=document.createElement("button");allOn.type="button";allOn.textContent="فعال‌سازی همه";allOn.addEventListener("click",()=>applyPermissionsToAll(true));
  const allOff=document.createElement("button");allOff.type="button";allOff.textContent="غیرفعال‌سازی همه";allOff.addEventListener("click",()=>applyPermissionsToAll(false));
  allOn.disabled=allOff.disabled=!students.length;actions.append(allOn,allOff);tools.append(actions);card.append(tools);list.append(card);
 }
 if(!students.length){const empty=document.createElement("div");empty.className="people-empty";empty.textContent="هنوز دانش‌آموزی وارد کلاس نشده است.";list.append(empty)}
 students.forEach(p=>{
  const card=document.createElement("details");card.className="person-card";
  const row=document.createElement("summary");row.className="person-row";
  const av=document.createElement("div");av.className="person-avatar";av.textContent=(p.name||"م").slice(0,1);
  const info=document.createElement("div");info.className="file-info";
  const name=document.createElement("div");name.className="file-title";name.textContent=(p.name||"کاربر")+(p.id===myId?" (شما)":"");
  const role=document.createElement("div");role.className="file-meta";role.textContent="حاضر در کلاس";
  info.append(name,role);const arrow=document.createElement("span");arrow.className="person-chevron";arrow.textContent="⌄";row.append(av,info,arrow);card.append(row);
  const tools=document.createElement("div");tools.className="person-tools";
  Object.entries(labels).forEach(([key,label])=>{const l=document.createElement("label"),c=document.createElement("input");c.type="checkbox";c.checked=!!p.permissions?.[key];c.addEventListener("change",()=>{if(!socketSend({type:"permission_set",target_id:p.id,permission:key,allowed:c.checked})){c.checked=!c.checked;toast("ارتباط کلاس برقرار نیست.")}});l.append(c,document.createTextNode(label));tools.append(l)});
  const attendance=document.createElement("div");attendance.className="attendance-tools";["present","absent"].forEach(status=>{const b=document.createElement("button");b.textContent=status==="present"?"ثبت حضور":"ثبت غیبت";b.addEventListener("click",()=>socketSend({type:"attendance_mark",target_id:p.id,status}));attendance.append(b)});tools.append(attendance);card.append(tools);list.append(card)
 })
}
function applyPermissionsToAll(allowed){
 if(!isTeacher)return;
 const students=[...participants.values()].filter(p=>p.role!=="teacher");
 if(!students.length)return toast("دانش‌آموزی برای اعمال مجوز وجود ندارد.");
 const keys=["microphone","camera","board_write","file_upload","screen_share","raise_hand"];
 let failed=false;
 students.forEach(p=>keys.forEach(permission=>{if(!socketSend({type:"permission_set",target_id:p.id,permission,allowed}))failed=true}));
 toast(failed?"ارسال بعضی از مجوزها ناموفق بود؛ اتصال کلاس را بررسی کنید.":allowed?"همه مجوزها برای دانش‌آموزان فعال شد.":"همه مجوزها برای دانش‌آموزان غیرفعال شد.")
}
function renderGallery(){const cameraBox=$("cameraList"),speakerBox=$("speakingList"),sidePanel=$("sidePanel");const cams=[...participants.values()].filter(p=>p.cameraOn&&p.videoEl).slice(0,12);const keep=new Set(cams.map(p=>p.id));if(cameraBox){[...cameraBox.children].forEach(n=>{if(!keep.has(n.dataset.person))n.remove()});cams.forEach(p=>{let tile=p.tile&&p.tile.isConnected?p.tile:cameraBox.querySelector('[data-person="'+CSS.escape(p.id)+'"]');if(!tile){tile=document.createElement("div");tile.className="person camera-on";tile.dataset.person=p.id;const av=document.createElement("div");av.className="person-avatar";const label=document.createElement("div");label.className="person-label";tile.append(av,label);p.tile=tile;p.avatar=av}tile.classList.toggle("speaking",!!p.speaking);if(p.videoEl&&p.videoEl.parentElement!==tile)tile.insertBefore(p.videoEl,tile.firstChild);if(p.avatar){p.avatar.hidden=!!p.videoEl;p.avatar.textContent=(p.name||"م").slice(0,1)}const label=tile.querySelector(".person-label");if(label)label.textContent=(p.name||"کاربر")+(p.role==="teacher"?" · مدرس":"");cameraBox.append(tile)})}if(speakerBox){speakerBox.replaceChildren();const speakers=[...participants.values()].filter(p=>p.speaking);if(!speakers.length){const empty=document.createElement("span");empty.className="speaking-empty";empty.textContent="کسی در حال صحبت نیست";speakerBox.append(empty)}else speakers.forEach(p=>{const chip=document.createElement("span");chip.className="speaker-chip";chip.textContent=(p.name||"ش").slice(0,1);chip.title=p.name||"شرکت‌کننده";speakerBox.append(chip)})}if(sidePanel)sidePanel.classList.toggle("has-gallery",cams.length>0||[...participants.values()].some(p=>p.speaking))}
function updateCounts(){const n=participants.size;$("participantCount").textContent=n+" نفر حاضر";$("peopleCount").textContent=n+" نفر حاضر";renderPeople()}
function updatePermissionUI(){
 const mine=participants.get(myId)?.permissions||{};
 const allowed=key=>isTeacher||mine[key]===true;
 const show=(el,visible)=>{if(!el)return;el.hidden=!visible;el.classList.toggle("role-hidden",!visible)};
 const hasPrompt=!isTeacher&&!!currentPrompt;
 const canWrite=allowed("board_write");

 // Main controls and message access are core features for every class member.
 show($("classMenuToggle"),isTeacher);
 show($("chatToggle"),true);
 show($("soundBtn"),true);
 show($("leaveBtn"),true);
 show($("showFilesPanel"),isTeacher||allowed("file_upload"));
 show($("mobilePanelToggle"),false);
 show($("stageActions"),false);show($("activateBoardBtn"),isTeacher);
 show($("sidePanel"),true);

 // Optional publishing/upload controls appear only after explicit teacher permission.
 show($("micBtn"),allowed("microphone"));
 show($("cameraBtn"),allowed("camera"));
 show($("screenShareMenu"),allowed("screen_share"));
 show($("screenBtn"),allowed("screen_share"));

 // Viewing controls (select, hand-pan and zoom) remain available to everyone.
 const isPdf=activeFile?.kind==="pdf";
 show($("presentationTools"),presentationVisible&&!!activeFile&&["board","image","pdf"].includes(activeFile.kind));
 show($("prevPage"),isTeacher&&isPdf);show($("nextPage"),isTeacher&&isPdf);show($("pageLabel"),isPdf);
 show($("penTool"),canWrite);show($("eraserTool"),canWrite);show($("boardColorControl"),canWrite);show($("boardWidthControl"),canWrite);show($("clearMarks"),isTeacher);
 document.querySelectorAll("[data-board-tool]").forEach(button=>{
  const tool=button.dataset.boardTool;
  button.hidden=!canWrite&&!["select","hand"].includes(tool);
 });
 document.querySelectorAll("[data-board-action]").forEach(button=>{
  const action=button.dataset.boardAction;
  button.hidden=!isTeacher&&!["fit","export"].includes(action);
 });
 show($("classInteractionMenu"),isTeacher||allowed("raise_hand")||hasPrompt);
 show($("teacherClassMenu"),isTeacher);
 show($("anonymousInboxToggle"),isTeacher&&anonymousQuestionCount>0);
 show($("blankBoardBtn"),isTeacher);
 show($("openFiles"),isTeacher||allowed("file_upload"));
 show($("fullScreenBtn"),isTeacher);
 show($("copyInvite"),isTeacher);
 show($("menuFilesBtn"),isTeacher||allowed("file_upload"));
 show($("menuPreviousPage"),isTeacher&&isPdf);
 show($("menuNextPage"),isTeacher&&isPdf);
 show($("menuZoomIn"),true);
 show($("menuZoomOut"),true);
 show($("menuZoomFit"),true);

 // Chat remains reachable; roster and teacher-management panels remain private to the teacher.
 show(document.querySelector('.side-tabs [data-tab="chatPanel"]'),true);
 show(document.querySelector('.side-tabs [data-tab="peoplePanel"]'),isTeacher);
 show(document.querySelector('.side-tabs [data-tab="interactPanel"]'),isTeacher||(!isTeacher&&(allowed("raise_hand")||hasPrompt)));
 show($("chatPanel"),true);
 show($("peoplePanel"),isTeacher);
 show($("interactPanel"),isTeacher||(!isTeacher&&(allowed("raise_hand")||hasPrompt)));
 show(document.querySelector(".people-global-actions"),isTeacher);
 show($("attendanceSummary"),isTeacher);
 show($("studentQuestionCard"),!isTeacher&&allowed("raise_hand"));
 show($("studentReactionsCard"),!isTeacher&&allowed("raise_hand"));
 show($("studentInteraction"),!isTeacher&&(allowed("raise_hand")||hasPrompt));
 show($("teacherInteraction"),isTeacher);

 $("micBtn").disabled=!allowed("microphone")||(!isTeacher&&!canPublish);
 $("cameraBtn").disabled=!allowed("camera")||(!isTeacher&&!canPublish);
 $("screenBtn").disabled=!allowed("screen_share")||(!isTeacher&&!canPublish);
 if(activeFile?.kind==="board"&&presentationVisible)requestAnimationFrame(setBoardSize);
 else if(activeFile&&["image","pdf"].includes(activeFile.kind))setupAnnotationCanvas();
  syncCanvasInteraction();
}async function connectMedia(){if(!rtc||!myId||!sessionKey)return;try{const r=await fetch("/api/token",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({room_id:roomId,client_id:myId,session_key:sessionKey})});const data=await r.json().catch(()=>({}));if(!r.ok)throw new Error(data.detail||"توکن تماس دریافت نشد.");mediaRoom=new rtc.Room({adaptiveStream:true,dynacast:true,audioCaptureDefaults:{echoCancellation:true,noiseSuppression:true,autoGainControl:true},videoCaptureDefaults:{resolution:rtc.VideoPresets.h720.resolution,frameRate:24}});mediaRoom.on(rtc.RoomEvent.TrackSubscribed,onTrackSubscribed).on(rtc.RoomEvent.TrackUnsubscribed,onTrackUnsubscribed).on(rtc.RoomEvent.ParticipantConnected,p=>addParticipant({id:p.identity,name:p.name||p.identity})).on(rtc.RoomEvent.ParticipantDisconnected,p=>removeParticipant(p.identity)).on(rtc.RoomEvent.DataReceived,onDataReceived).on(rtc.RoomEvent.ActiveSpeakersChanged,onSpeakers);await mediaRoom.connect(data.url,data.token);mediaRoom.remoteParticipants.forEach(p=>{addParticipant({id:p.identity,name:p.name||p.identity});p.trackPublications.forEach(pub=>{if(pub.track)onTrackSubscribed(pub.track,pub,p)})});addParticipant({id:myId,name:myName,role:isTeacher?"teacher":"student",can_publish:canPublish});updateCounts()}catch(e){console.warn("LiveKit connection:",e);toast("کلاس و چت فعال‌اند، اما سرویس تماس صوتی/تصویری در دسترس نیست.")}}
async function reconnectMedia(){if(mediaRoom){try{await mediaRoom.disconnect()}catch(e){}mediaRoom=null}await connectMedia()}
function mediaTile(participant){let p=participants.get(participant.identity);if(!p){addParticipant({id:participant.identity,name:participant.name||participant.identity});p=participants.get(participant.identity)}return p}
function onTrackSubscribed(track,publication,participant){const p=mediaTile(participant);if(!p)return;const el=track.attach();el.autoplay=true;el.playsInline=true;el.style.cssText="position:absolute;inset:0;width:100%;height:100%;object-fit:cover";if(track.kind==="video"){p.videoEl=el;p.cameraOn=true;renderGallery()}else{el.style.display="none";$("room").append(el)}}
function onTrackUnsubscribed(track){track.detach().forEach(el=>{participants.forEach(p=>{if(p.videoEl===el){p.videoEl=null;p.cameraOn=false;p.tile=null}});el.remove()});renderGallery()}
function onSpeakers(list){const active=new Set(list.map(s=>s.identity));participants.forEach((p,id)=>{p.speaking=active.has(id)});renderGallery()}
function onDataReceived(payload,participant){try{const m=JSON.parse(dec.decode(payload));if(participant?.identity===myId)return;if(m.classroomSync)handleLiveSync(m);else if(m.classroomEvent)handleClassEvent(m,participant)}catch(e){console.warn("sync packet",e)}}
async function handleLiveSync(m){if(m.type==="show-board"){showBlankBoard(false);return}if(m.type==="show-file"){await openFile(m.file_id,false,m.page||1);return}if(m.type==="page"&&activeFile?.kind==="pdf"){await renderPdfPage(m.page,false);return}if(m.type==="video"&&activeFile?.kind==="video"){const v=$("sharedVideo");if(!v)return;videoSyncLock=true;if(Number.isFinite(m.time))try{v.currentTime=m.time}catch(e){}if(m.action==="play")await v.play().catch(()=>{});else if(m.action==="pause")v.pause();videoSyncLock=false;return}}
function sendClassEvent(event){return socketSend({type:"class_event",event})}function sendVideoSync(action){if(!isTeacher||videoSyncLock)return;const v=$("sharedVideo");if(v)liveSend({type:"video",action,time:v.currentTime})}
function startCooldown(sec){chatCooldown=Date.now()+sec*1000;clearInterval(chatTimer);const tick=()=>{const left=Math.max(0,Math.ceil((chatCooldown-Date.now())/1000));$("chatSend").disabled=left>0;$("chatSend").textContent=left?left+"ث":"ارسال";$("chatNote").textContent=left?"برای پیام بعدی "+left+" ثانیه صبر کنید.":"پیام‌رسانی فعال است."};tick();chatTimer=setInterval(()=>{tick();if(Date.now()>=chatCooldown)clearInterval(chatTimer)},200)}
$("chatForm").addEventListener("submit",e=>{e.preventDefault();const input=$("chatInput"),text=input.value.trim();if(!text)return;if(Date.now()<chatCooldown){toast("چند لحظه برای پیام بعدی صبر کنید.");return}if(!socketSend({type:"chat",text})){toast("ارتباط چت برقرار نیست.");return}input.value="";startCooldown(5)});
function renderChat(m){const box=$("chatList"),el=document.createElement("div");el.className="chat-msg fx-message"+(m.from===myId?" mine":"");const author=document.createElement("div");author.className="chat-author";author.textContent=m.name||"کاربر";const text=document.createElement("div");text.className="chat-text";text.textContent=m.text||"";const stamp=document.createElement("div");stamp.className="chat-stamp";stamp.textContent=m.timestamp?new Date(m.timestamp*1000).toLocaleTimeString("fa-IR",{hour:"2-digit",minute:"2-digit"}):"اکنون";el.append(author,text,stamp);box.append(el);while(box.children.length>120)box.firstChild.remove();box.scrollTop=box.scrollHeight;classroomFx("💬",m.from===myId?"پیام شما ارسال شد":(m.name||"یکی از اعضا")+" پیام فرستاد","chat")}
function addFile(file){if(!file||!file.file_id||files.has(file.file_id))return;files.set(file.file_id,file);renderFiles()}
function kindOf(file){const ext=(file.name||"").split(".").pop().toLowerCase();const type=(file.type||"").toLowerCase();if(type.startsWith("image/")||["png","jpg","jpeg","webp","gif"].includes(ext))return"image";if(type==="application/pdf"||ext==="pdf")return"pdf";if(type.startsWith("video/")||["mp4","webm","mov","m4v"].includes(ext))return"video";if(type.startsWith("audio/")||["mp3","wav","ogg","m4a"].includes(ext))return"audio";return"other"}
function renderFiles(){const box=$("fileList");box.replaceChildren();files.forEach(f=>{const row=document.createElement("div");row.className="file-row";const icon=document.createElement("div");icon.className="file-icon";const k=kindOf(f);icon.textContent=k==="pdf"?"PDF":k==="image"?"▧":k==="video"?"▶":k==="audio"?"♫":"FILE";const info=document.createElement("div");info.className="file-info";const name=document.createElement("div");name.className="file-title";name.textContent=f.name;const meta=document.createElement("div");meta.className="file-meta";meta.textContent=formatBytes(f.size||0)+" · "+(f.uploader||"عضو کلاس");info.append(name,meta);const actions=document.createElement("div");actions.className="file-actions";if(isTeacher&&k!=="other"){const open=document.createElement("button");open.textContent=k==="video"||k==="audio"?"پخش":"نمایش";open.addEventListener("click",()=>openFile(f.file_id,true));actions.append(open)}const down=document.createElement("button");down.textContent="↓";down.title="دریافت";down.addEventListener("click",()=>downloadFile(f));actions.append(down);row.append(icon,info,actions);box.append(row)})}
async function fetchFileBlob(file){const r=await fetch("/api/files/"+encodeURIComponent(roomId)+"/"+encodeURIComponent(file.file_id),{headers:{"X-Session-Key":sessionKey}});if(!r.ok)throw new Error("دریافت فایل از سرور ناموفق بود.");return await r.blob()}
async function downloadFile(file){try{const blob=await fetchFileBlob(file),url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download=file.name||"class-file";a.click();setTimeout(()=>URL.revokeObjectURL(url),5000)}catch(e){toast(e.message)}}
async function uploadFiles(fileList){const arr=[...fileList];for(const file of arr){if(file.size>25*1024*1024){toast(file.name+" از سقف ۲۵ مگابایت بیشتر است.");continue}try{toast("در حال بارگذاری "+file.name);const form=new FormData();form.append("file",file);const r=await fetch("/api/files/"+encodeURIComponent(roomId),{method:"POST",headers:{"X-Session-Key":sessionKey},body:form});const data=await r.json().catch(()=>({}));if(!r.ok)throw new Error(data.detail||"بارگذاری ناموفق بود.");addFile(data.file);if(isTeacher)await openFile(data.file.file_id,true)}catch(e){toast(e.message)}}}
$("fileInput").addEventListener("change",()=>{if($("fileInput").files.length)uploadFiles($("fileInput").files);$("fileInput").value=""});
$("openFiles").addEventListener("click",()=>$("fileInput").click());
async function openFile(id,broadcast=true,page=1){if(broadcast&&!isTeacher)return toast("انتخاب محتوای کلاس فقط در اختیار مدرس است.");const file=files.get(id);if(!file)return;try{const blob=await fetchFileBlob(file);if(mediaObjectUrl)URL.revokeObjectURL(mediaObjectUrl);mediaObjectUrl=URL.createObjectURL(blob);activeFile={...file,kind:kindOf(file),url:mediaObjectUrl};pdfDoc=null;pdfPage=page;zoom=1;$("emptyState").classList.remove("active");$("viewerScroll").hidden=false;$("docWrap").replaceChildren();$("docWrap").classList.remove("board-canvas-wrap");$("mediaPlayer").hidden=true;$("contentTitle").textContent=file.name;$("contentHint").textContent=activeFile.kind==="pdf"?"قلم و هایلایتر روی صفحه فعال است":activeFile.kind==="image"?"می‌توانید روی تصویر بنویسید":activeFile.kind==="video"?"پخش ویدئوی کلاس":"محتوای اشتراکی";$("presentationTools").hidden=!isTeacher||!["image","pdf"].includes(activeFile.kind);if(activeFile.kind==="image"){const img=document.createElement("img");img.src=mediaObjectUrl;img.alt=file.name;img.onload=()=>{const w=Math.min(img.naturalWidth,1100),h=Math.min(img.naturalHeight,700);docNaturalWidth=w;docNaturalHeight=h;setDocSize(w,h);setupAnnotationCanvas()};$("docWrap").append(img)}else if(activeFile.kind==="pdf"){if(!window.pdfjsLib)throw new Error("نمایشگر PDF بارگذاری نشد.");const bytes=await blob.arrayBuffer();pdfDoc=await pdfjsLib.getDocument({data:bytes}).promise;await renderPdfPage(page,false);await buildPdfSlideStrip()}else if(activeFile.kind==="video"||activeFile.kind==="audio"){const v=document.createElement(activeFile.kind);v.id="sharedVideo";v.src=mediaObjectUrl;v.playsInline=true;v.preload="metadata";if(activeFile.kind==="video"){v.style.maxWidth="100%";v.style.maxHeight="100%";v.style.objectFit="contain"}else{v.style.width="min(600px,90%)"}$("docWrap").style.width="100%";$("docWrap").style.height="100%";$("docWrap").style.background="#000";$("docWrap").append(v);$("mediaPlayer").hidden=false;v.addEventListener("timeupdate",()=>{if(!videoSyncLock){$("seekBar").value=v.duration?Math.round(v.currentTime/v.duration*1000):0;$("currentTime").textContent=formatTime(v.currentTime)}});v.addEventListener("loadedmetadata",()=>{$("duration").textContent=formatTime(v.duration);if(broadcast&&isTeacher)sendVideoSync("pause")});v.addEventListener("play",()=>sendVideoSync("play"));v.addEventListener("pause",()=>sendVideoSync("pause"));$("playPause").onclick=()=>{if(!isTeacher)return toast("کنترل پخش با مدرس است.");v.paused?v.play():v.pause()};$("muteVideo").onclick=()=>{v.muted=!v.muted;$("muteVideo").textContent=v.muted?"🔇":"🔊"};$("seekBar").oninput=()=>{if(isTeacher&&v.duration)v.currentTime=(Number($("seekBar").value)/1000)*v.duration};}else{const msg=document.createElement("div");msg.className="presentation-empty active";msg.innerHTML='<div><div class="empty-icon">⇩</div><strong>این فایل برای دانلود آماده است</strong><span>پیش‌نمایش این نوع فایل در کلاس فعال نیست.</span></div>';$("docWrap").append(msg)}setPresentationVisible(true,false);if(broadcast&&isTeacher)liveSend({type:"show-file",file_id:id,page});updatePermissionUI();if(activeFile.kind!=="video"&&activeFile.kind!=="audio")setupAnnotationCanvas()}catch(e){console.error(e);toast(e.message||"بازکردن فایل ناموفق بود.")}}
function setDocSize(w,h){
 const wrap=$("docWrap"),viewer=$("viewerScroll"),style=getComputedStyle(viewer),ratio=w/Math.max(1,h);
 const horizontalPadding=parseFloat(style.paddingLeft)||0,verticalPadding=parseFloat(style.paddingTop)||0;
 const maxW=Math.max(1,viewer.clientWidth-horizontalPadding-(parseFloat(style.paddingRight)||0));
 const maxH=Math.max(1,viewer.clientHeight-verticalPadding-(parseFloat(style.paddingBottom)||0));
 const fitW=Math.min(maxW,maxH*ratio),width=fitW*zoom,height=width/ratio;
 wrap.classList.remove("board-canvas-wrap");
 wrap.style.aspectRatio=ratio;wrap.style.width=width+"px";wrap.style.height=height+"px";
 wrap.style.maxWidth="none";wrap.style.maxHeight="none";wrap.style.background="#fff";wrap.style.margin="auto";
 requestAnimationFrame(()=>{setupAnnotationCanvas();renderBoardObjects()});
}
function setBoardSize(){
 const wrap=$("docWrap"),viewer=$("viewerScroll");
 if(!wrap||!viewer)return;
 const style=getComputedStyle(viewer);
 const paddingX=(parseFloat(style.paddingLeft)||0)+(parseFloat(style.paddingRight)||0);
 const paddingY=(parseFloat(style.paddingTop)||0)+(parseFloat(style.paddingBottom)||0);
 const availableWidth=Math.max(1,viewer.clientWidth-paddingX);
 const availableHeight=Math.max(1,viewer.clientHeight-paddingY);
 const fitSide=Math.max(1,Math.floor(Math.min(availableWidth,availableHeight)));
 const side=Math.max(1,Math.round(fitSide*zoom));
 wrap.classList.add("board-canvas-wrap");
 wrap.style.aspectRatio="1 / 1";
 wrap.style.width=side+"px";
 wrap.style.height=side+"px";
 wrap.style.maxWidth="none";
 wrap.style.maxHeight="none";
 wrap.style.margin="auto";
 wrap.style.background="#fff";
 wrap.style.setProperty("--board-scale",String(side/1200));
 const surface=wrap.querySelector(".board-surface");
 if(surface){
  surface.style.width="100%";
  surface.style.height="100%";
  surface.style.minHeight="0";
 }
 requestAnimationFrame(()=>{setupAnnotationCanvas();renderBoardObjects()});
}
function updateSlideStrip(){const track=$("slideStripTrack");if(!track||!pdfDoc)return;track.querySelectorAll(".slide-thumb").forEach((b,i)=>b.classList.toggle("active",i+1===pdfPage));const active=track.querySelector(".slide-thumb.active");if(active)active.scrollIntoView({block:"nearest",inline:"nearest",behavior:"smooth"})}
async function buildPdfSlideStrip(){const strip=$("slideStrip"),track=$("slideStripTrack");if(!strip||!track||!pdfDoc)return;track.replaceChildren();strip.hidden=pdfDoc.numPages<2;if(strip.hidden)return;const count=Math.min(pdfDoc.numPages,80);for(let n=1;n<=count;n++){const button=document.createElement("button");button.type="button";button.className="slide-thumb"+(n===pdfPage?" active":"");button.title=isTeacher?"رفتن به اسلاید "+n:"نمایش اسلاید "+n+"؛ تغییر اسلاید با مدرس است";button.setAttribute("aria-label","اسلاید "+n);button.disabled=!isTeacher;const number=document.createElement("span");number.textContent=String(n);button.append(number);if(isTeacher)button.onclick=()=>renderPdfPage(n,true);track.append(button);try{const page=await pdfDoc.getPage(n),base=page.getViewport({scale:1}),scale=Math.min(74/base.width,48/base.height),viewport=page.getViewport({scale}),canvas=document.createElement("canvas");canvas.width=Math.max(1,Math.round(viewport.width));canvas.height=Math.max(1,Math.round(viewport.height));await page.render({canvasContext:canvas.getContext("2d"),viewport}).promise;button.insertBefore(canvas,number)}catch(err){button.textContent=String(n)}}if(pdfDoc.numPages>count){const more=document.createElement("span");more.className="slide-strip-label";more.textContent="+"+(pdfDoc.numPages-count)+" صفحه";track.append(more)}updateSlideStrip()}
async function renderPdfPage(page,broadcast=true){
 if(!pdfDoc)return;
 pdfPage=Math.max(1,Math.min(pdfDoc.numPages,page));
 const p=await pdfDoc.getPage(pdfPage),area=$("viewerScroll").getBoundingClientRect(),style=getComputedStyle($("viewerScroll"));
 const availW=Math.max(1,area.width-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight));
 const availH=Math.max(1,area.height-parseFloat(style.paddingTop)-parseFloat(style.paddingBottom));
 const base=p.getViewport({scale:1}),fitScale=Math.min(availW/base.width,availH/base.height,1.8);
 const vp=p.getViewport({scale:fitScale*zoom}),pixelRatio=Math.min(window.devicePixelRatio||1,2);
 const canvas=document.createElement("canvas");canvas.className="pdf-page";
 canvas.width=Math.max(1,Math.round(vp.width*pixelRatio));canvas.height=Math.max(1,Math.round(vp.height*pixelRatio));
 canvas.style.width=vp.width+"px";canvas.style.height=vp.height+"px";
 const wrap=$("docWrap");wrap.replaceChildren(canvas);wrap.style.aspectRatio=vp.width/vp.height;
 wrap.style.width=vp.width+"px";wrap.style.height=vp.height+"px";wrap.style.maxWidth="none";wrap.style.maxHeight="none";wrap.style.margin="0 auto 24px";wrap.style.background="#fff";
 await p.render({canvasContext:canvas.getContext("2d"),viewport:vp,transform:pixelRatio===1?null:[pixelRatio,0,0,pixelRatio,0,0]}).promise;
 setupAnnotationCanvas();renderBoardObjects();
 $("pageLabel").textContent=pdfPage+" / "+pdfDoc.numPages;$("prevPage").disabled=pdfPage<=1;$("nextPage").disabled=pdfPage>=pdfDoc.numPages;updateSlideStrip();
 if(broadcast&&isTeacher)liveSend({type:"page",page:pdfPage});
}
let annotationResizeObserver=null,annotationResizeFrame=0;function observeAnnotationSize(){const wrap=$("docWrap");if(!wrap||typeof ResizeObserver==="undefined")return;if(!annotationResizeObserver){annotationResizeObserver=new ResizeObserver(()=>{if(annotationResizeFrame)return;annotationResizeFrame=requestAnimationFrame(()=>{annotationResizeFrame=0;if(activeFile&&["image","pdf","board"].includes(activeFile.kind))setupAnnotationCanvas()})})}annotationResizeObserver.observe(wrap)}
function syncCanvasInteraction(){
 const canvas=$("annotationCanvas");
 const viewer=$("viewerScroll");
 const hasCanvasContent=!!(activeFile&&["image","pdf","board"].includes(activeFile.kind)&&presentationVisible);
 const canDraw=hasCanvasContent&&boardCanWrite()&&!["select","hand"].includes(activeTool);
 if(canvas){
  canvas.style.pointerEvents=canDraw?"auto":"none";
  canvas.style.cursor=activeTool==="hand"?"grab":activeTool==="select"?"default":"crosshair";
  canvas.style.touchAction=canDraw?"none":"pan-x pan-y";
 }
 if(viewer){
  viewer.classList.toggle("pan-mode",activeTool==="hand");
  viewer.style.touchAction=(activeTool==="hand"||spacePanDown)?"none":"pan-x pan-y";
 }
}
function setupAnnotationCanvas(){
 if(!activeFile||!["image","pdf","board"].includes(activeFile.kind))return null;
 const wrap=$("docWrap");
 if(!wrap)return null;
 let canvas=wrap.querySelector("#annotationCanvas");
 if(!canvas){
  canvas=document.createElement("canvas");
  canvas.id="annotationCanvas";
  canvas.setAttribute("aria-label","لایه نوشتن روی تخته");
  canvas.setAttribute("role","img");
  wrap.append(canvas);
 }
 const rect=wrap.getBoundingClientRect();
 canvas.style.position="absolute";
 canvas.style.inset="0";
 canvas.style.display="block";
 canvas.style.width=Math.max(0,rect.width)+"px";
 canvas.style.height=Math.max(0,rect.height)+"px";
 canvas.style.maxWidth="none";
 canvas.style.maxHeight="none";
 canvas.style.zIndex="3";
 if(rect.width<1||rect.height<1){
  syncCanvasInteraction();
  observeAnnotationSize();
  return canvas;
 }
 const dpr=Math.max(1,Math.min(window.devicePixelRatio||1,2));
 const pixelWidth=Math.max(1,Math.round(rect.width*dpr));
 const pixelHeight=Math.max(1,Math.round(rect.height*dpr));
 if(canvas.width!==pixelWidth)canvas.width=pixelWidth;
 if(canvas.height!==pixelHeight)canvas.height=pixelHeight;
 const context=canvas.getContext("2d");
 if(!context)return canvas;
 context.setTransform(dpr,0,0,dpr,0,0);
 syncCanvasInteraction();
 redrawAnnotations();
 observeAnnotationSize();
 return canvas;
}
function currentContext(){return(activeFile?.kind==="board"?"board":(activeFile?.file_id||"board"))+"_"+(activeFile?.kind==="pdf"?pdfPage:1)+"_"}
function visibleStrokes(){return boardStrokes.filter(s=>s.id.startsWith(currentContext()))}
let boardStrokes=[],boardObjects=[];
function loadStrokes(items){boardStrokes=Array.isArray(items)?items:[];redrawAnnotations();renderBoardObjects()}
function drawStroke(ctx,stroke,w,h){
 if(!ctx||!Array.isArray(stroke?.points)||!stroke.points.length||w<=0||h<=0)return;
 const points=stroke.points.filter(point=>Number.isFinite(Number(point?.x))&&Number.isFinite(Number(point?.y)));
 if(!points.length)return;
 const boardScale=activeFile?.kind==="board"?Math.min(w,h)/1200:1;
 const logicalWidth=Math.max(1,Math.min(30,Number(stroke.width)||6));
 const lineWidth=Math.max(.65,logicalWidth*boardScale);
 const color=stroke.color||"#2878d0";
 ctx.save();
 ctx.globalCompositeOperation=stroke.erase?"destination-out":"source-over";
 ctx.strokeStyle=color;
 ctx.fillStyle=color;
 ctx.lineWidth=lineWidth;
 ctx.lineCap="round";
 ctx.lineJoin="round";
 ctx.beginPath();
 if(points.length===1){
  ctx.arc(points[0].x*w,points[0].y*h,Math.max(.5,lineWidth/2),0,Math.PI*2);
  ctx.fill();
 }else{
  ctx.moveTo(points[0].x*w,points[0].y*h);
  for(let i=1;i<points.length;i++)ctx.lineTo(points[i].x*w,points[i].y*h);
  ctx.stroke();
 }
 ctx.restore();
}
function redrawAnnotations(){
 const canvas=$("annotationCanvas");
 if(!canvas)return;
 const rect=canvas.getBoundingClientRect();
 const context=canvas.getContext("2d");
 if(!context)return;
 const dpr=Math.max(1,Math.min(window.devicePixelRatio||1,2));
 context.setTransform(dpr,0,0,dpr,0,0);
 context.clearRect(0,0,rect.width,rect.height);
 visibleStrokes().forEach(stroke=>drawStroke(context,stroke,rect.width,rect.height));
}
function handleBoardMessage(m){
 if(m.type==="board_clear"){boardStrokes=[];boardObjects=[];redrawAnnotations();renderBoardObjects();return}
 if(m.type==="board_state"){boardStrokes=Array.isArray(m.board)?m.board:[];boardObjects=Array.isArray(m.board_objects)?m.board_objects:[];redrawAnnotations();renderBoardObjects();return}
 if(m.type==="board_object_add"){addBoardObject(m.object);return}
 if(m.type==="board_begin"){if(m.stroke&&m.stroke.id&&!boardStrokes.some(stroke=>stroke.id===m.stroke.id)){boardStrokes.push(m.stroke);redrawAnnotations()}return}
 if(m.type==="board_point"){const s=boardStrokes.find(x=>x.id===m.id);if(s){s.points.push({x:m.x,y:m.y});redrawAnnotations()}}
}
function setTool(tool){
 const allowedTools=["select","pen","marker","eraser","hand","line","arrow","rect","ellipse","text","sticky"];
 if(!allowedTools.includes(tool))return;
 activeTool=tool;
 const primaryTools={select:"selectTool",pen:"penTool",marker:"markerTool",eraser:"eraserTool"};
 Object.entries(primaryTools).forEach(([name,id])=>{
  const button=$(id);
  if(!button)return;
  const selected=name===tool;
  button.classList.toggle("active",selected);
  button.setAttribute("aria-pressed",String(selected));
 });
 document.querySelectorAll("[data-board-tool]").forEach(button=>{
  const selected=button.dataset.boardTool===tool;
  button.classList.toggle("active",selected);
  button.setAttribute("aria-pressed",String(selected));
 });
 syncCanvasInteraction();
}
$("selectTool").onclick=()=>setTool("select");
/* Homepage theme preference and scroll-triggered typography */
(function(){
 const lobby=document.getElementById("lobby"),toggle=document.getElementById("themeToggle");
 if(!lobby||!toggle)return;
 let theme="dark";try{theme=localStorage.getItem("shayan-home-theme")==="light"?"light":"dark"}catch(e){}
 function applyTheme(next){theme=next;lobby.dataset.theme=theme;const icon=toggle.querySelector(".theme-icon"),label=toggle.querySelector(".theme-label");if(icon)icon.textContent=theme==="dark"?"☼":"☾";if(label)label.textContent=theme==="dark"?"حالت روشن":"حالت تاریک";toggle.setAttribute("aria-label",theme==="dark"?"فعال‌کردن حالت روشن":"فعال‌کردن حالت تاریک");try{localStorage.setItem("shayan-home-theme",theme)}catch(e){}}
 applyTheme(theme);toggle.addEventListener("click",()=>applyTheme(theme==="dark"?"light":"dark"));
 const reduce=(window.matchMedia&&window.matchMedia("(prefers-reduced-motion: reduce)").matches)||document.documentElement.classList.contains("low-motion");
 if(reduce){document.querySelectorAll("#lobby .reveal-word").forEach(x=>x.style.opacity="1");return}
 const textTargets=document.querySelectorAll("#lobby .hero-copy h1,#lobby .hero-copy>p,#lobby .scene-copy h2,#lobby .scene-copy>p,#lobby .section-heading h2,#lobby .section-heading p,#lobby .feature-card h3,#lobby .feature-card p,#lobby .steps-grid h3,#lobby .steps-grid p");
 textTargets.forEach(el=>{
  if(el.dataset.wordReady)return;el.dataset.wordReady="1";
  const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);const nodes=[];while(walker.nextNode())if(walker.currentNode.nodeValue.trim())nodes.push(walker.currentNode);
  nodes.forEach(node=>{const parts=node.nodeValue.split(/(\s+)/);const frag=document.createDocumentFragment();let n=0;parts.forEach(part=>{if(!part)return;if(/^\s+$/.test(part)){frag.append(document.createTextNode(part));return}const span=document.createElement("span");span.className="reveal-word";span.textContent=part;span.style.transitionDelay=Math.min(n*42,650)+"ms";n++;frag.append(span)});node.parentNode.replaceChild(frag,node)});
 });
 const revealTargets=document.querySelectorAll("#lobby .landing-section,#lobby .future-class-scene,#lobby .quick-entry,#lobby .feature-card,#lobby .steps-grid>div,#lobby .faq-section details");
 if("IntersectionObserver"in window){
  const observer=new IntersectionObserver(entries=>entries.forEach(entry=>{if(entry.isIntersecting){entry.target.classList.add("is-visible","is-revealed");observer.unobserve(entry.target)}}),{root:lobby,threshold:.13,rootMargin:"0px 0px -5% 0px"});
  revealTargets.forEach(el=>{el.classList.add("scroll-reveal");observer.observe(el)});
  document.querySelectorAll("#lobby .reveal-word").forEach(el=>{const parent=el.closest(".hero-copy,.scene-copy,.section-heading,.feature-card,.steps-grid>div");if(parent&&!parent.classList.contains("scroll-reveal"))parent.classList.add("is-revealed")});
 }else document.querySelectorAll("#lobby .scroll-reveal,#lobby .reveal-word").forEach(el=>el.classList.add("is-visible","is-revealed"));
})();

setTool("select");$("penTool").onclick=()=>setTool("pen");$("markerTool").onclick=()=>setTool("marker");$("eraserTool").onclick=()=>setTool("eraser");
function annotationPoint(event,canvas=$("annotationCanvas")){
 if(!canvas)return null;
 const rect=canvas.getBoundingClientRect();
 return{
  x:Math.max(0,Math.min(1,(event.clientX-rect.left)/Math.max(1,rect.width))),
  y:Math.max(0,Math.min(1,(event.clientY-rect.top)/Math.max(1,rect.height)))
 };
}
const shapeTools=new Set(["line","arrow","rect","ellipse"]);
function isShapeTool(tool){return shapeTools.has(tool)}
function boardCanWrite(){
 return isTeacher||participants.get(myId)?.permissions?.board_write===true;
}
function sendBoardStroke(stroke){
 const points=Array.isArray(stroke.points)?stroke.points:[];
 if(!points.length)return false;
 const localStroke={...stroke,points:points.map(point=>({x:point.x,y:point.y}))};
 boardStrokes.push(localStroke);
 redrawAnnotations();
 const started=socketSend({type:"board_begin",stroke:{...localStroke,points:[localStroke.points[0]]}});
 if(!started){
  toast("ارتباط کلاس قطع است؛ این نوشته فقط روی همین دستگاه دیده می‌شود.");
  return false;
 }
 for(const point of localStroke.points.slice(1)){
  socketSend({type:"board_point",id:localStroke.id,x:point.x,y:point.y});
 }
 socketSend({type:"board_end",id:localStroke.id});
 return true;
}
function createShapePoints(kind,start,end){
 const dx=end.x-start.x,dy=end.y-start.y;
 if(kind==="line")return[start,end];
 if(kind==="arrow"){
  const angle=Math.atan2(dy,dx);
  const length=Math.max(.012,Math.min(.045,Math.hypot(dx,dy)*.28));
  return[
   start,
   end,
   {x:end.x-length*Math.cos(angle-.48),y:end.y-length*Math.sin(angle-.48)},
   end,
   {x:end.x-length*Math.cos(angle+.48),y:end.y-length*Math.sin(angle+.48)}
  ];
 }
 if(kind==="rect"){
  return[start,{x:end.x,y:start.y},end,{x:start.x,y:end.y},start];
 }
 if(kind==="ellipse"){
  const centerX=(start.x+end.x)/2,centerY=(start.y+end.y)/2;
  const radiusX=Math.abs(dx)/2,radiusY=Math.abs(dy)/2,points=[];
  for(let i=0;i<=48;i++){
   const angle=i/48*Math.PI*2;
   points.push({x:centerX+Math.cos(angle)*radiusX,y:centerY+Math.sin(angle)*radiusY});
  }
  return points;
 }
 return[start,end];
}
function createBoardObject(kind,point){
 const promptText=window.prompt(kind==="sticky"?"متن یادداشت را بنویسید:":"متن را وارد کنید:");
 if(!promptText||!promptText.trim())return;
 const penColor=$("penColor")?.value||"#2878d0";
 const object={
  id:currentContext()+"obj_"+Date.now().toString(36)+Math.random().toString(36).slice(2,7),
  kind,
  text:promptText.trim().slice(0,500),
  x:point.x,
  y:point.y,
  color:kind==="sticky"?"#fff1a8":penColor
 };
 if(!socketSend({type:"board_object_add",object})){
  toast("ارتباط کلاس قطع است؛ یادداشت ارسال نشد.");
 }
}
let shapeEndPoint=null;
function renderShapePreview(){
 if(!drawing||!currentStroke||!isShapeTool(currentStroke.tool))return;
 const canvas=$("annotationCanvas");
 if(!canvas)return;
 const rect=canvas.getBoundingClientRect();
 redrawAnnotations();
 drawStroke(
  canvas.getContext("2d"),
  {...currentStroke,points:createShapePoints(currentStroke.tool,currentStroke.points[0],shapeEndPoint||currentStroke.points[0])},
  rect.width,
  rect.height
 );
}
function endStroke(finalPoint=null){
 if(!drawing||!currentStroke)return;
 if(isShapeTool(currentStroke.tool)&&finalPoint)shapeEndPoint=finalPoint;
 const finished={...currentStroke,points:[...currentStroke.points]};
 drawing=false;
 if(isShapeTool(finished.tool)){
  finished.points=createShapePoints(finished.tool,finished.points[0],shapeEndPoint||finished.points[0]);
  delete finished.tool;
  sendBoardStroke(finished);
 }else{
  socketSend({type:"board_end",id:finished.id});
 }
 currentStroke=null;
 shapeEndPoint=null;
 drawingPointerId=null;
 redrawAnnotations();
}
function beginDrawingPointer(event){
 const canvas=$("annotationCanvas");
 if(!canvas||event.target!==canvas)return;
 if(spacePanDown||event.isPrimary===false||(event.pointerType==="mouse"&&event.button!==0))return;
 if(!boardCanWrite()||!activeFile||!["image","pdf","board"].includes(activeFile.kind)||!presentationVisible)return;
 if(activeTool==="select"||activeTool==="hand")return;
 const point=annotationPoint(event,canvas);
 if(!point)return;
 event.preventDefault();
 if(activeTool==="text"||activeTool==="sticky"){
  createBoardObject(activeTool,point);
  return;
 }
 if(drawing)return;
 drawing=true;
 drawingPointerId=event.pointerId;
 shapeEndPoint=point;
 const id=(currentContext()+Date.now().toString(36)+Math.random().toString(36).slice(2,5)).slice(0,60);
 const selectedWidth=Math.max(1,Math.min(18,Number($("penWidth")?.value||6)));
 currentStroke={
  id,
  color:activeTool==="marker"?"#f2dc55":($("penColor")?.value||"#2878d0"),
  width:activeTool==="marker"?Math.min(30,Math.max(10,selectedWidth*3)):activeTool==="eraser"?Math.min(30,Math.max(14,selectedWidth*3)):selectedWidth,
  erase:activeTool==="eraser",
  tool:activeTool,
  points:[point]
 };
 if(isShapeTool(activeTool)){
  renderShapePreview();
 }else{
  boardStrokes.push(currentStroke);
  if(!socketSend({type:"board_begin",stroke:{...currentStroke,points:[point]}})){
   toast("ارتباط کلاس قطع است؛ این نوشته فقط روی همین دستگاه دیده می‌شود.");
  }
  const rect=canvas.getBoundingClientRect();
  drawStroke(canvas.getContext("2d"),currentStroke,rect.width,rect.height);
 }
 try{canvas.setPointerCapture(event.pointerId)}catch(error){
  console.warn("Could not capture drawing pointer:",error);
 }
}
function moveDrawingPointer(event){
 if(!drawing||!currentStroke||event.pointerId!==drawingPointerId)return;
 const canvas=$("annotationCanvas");
 if(!canvas)return;
 let samples=[event];
 if(typeof event.getCoalescedEvents==="function"){
  try{
   const coalesced=event.getCoalescedEvents();
   if(coalesced&&coalesced.length)samples=coalesced;
  }catch(error){}
 }
 if(isShapeTool(currentStroke.tool)){
  const point=annotationPoint(samples[samples.length-1],canvas);
  if(point){shapeEndPoint=point;renderShapePreview()}
  return;
 }
 const rect=canvas.getBoundingClientRect();
 const context=canvas.getContext("2d");
 for(const sample of samples){
  const point=annotationPoint(sample,canvas);
  if(!point)continue;
  const previous=currentStroke.points[currentStroke.points.length-1];
  if(Math.hypot(point.x-previous.x,point.y-previous.y)<.00015)continue;
  currentStroke.points.push(point);
  drawStroke(context,{...currentStroke,points:[previous,point]},rect.width,rect.height);
  socketSend({type:"board_point",id:currentStroke.id,x:point.x,y:point.y});
 }
}
function finishDrawingPointer(event,useEventPosition=false){
 if(drawingPointerId===null||event.pointerId!==drawingPointerId)return;
 const canvas=$("annotationCanvas");
 let finalPoint=null;
 if(useEventPosition&&canvas)finalPoint=annotationPoint(event,canvas);
 if(currentStroke&&!isShapeTool(currentStroke.tool)&&finalPoint){
  const previous=currentStroke.points[currentStroke.points.length-1];
  if(Math.hypot(finalPoint.x-previous.x,finalPoint.y-previous.y)>.00015){
   currentStroke.points.push(finalPoint);
   const rect=canvas.getBoundingClientRect();
   drawStroke(canvas.getContext("2d"),{...currentStroke,points:[previous,finalPoint]},rect.width,rect.height);
   socketSend({type:"board_point",id:currentStroke.id,x:finalPoint.x,y:finalPoint.y});
  }
 }
 endStroke(finalPoint);
 try{
  if(canvas?.hasPointerCapture?.(event.pointerId))canvas.releasePointerCapture(event.pointerId);
 }catch(error){}
}
$("presentation").addEventListener("pointerdown",beginDrawingPointer,{passive:false});
window.addEventListener("pointermove",moveDrawingPointer,{passive:false});
window.addEventListener("pointerup",event=>finishDrawingPointer(event,true),{passive:false});
window.addEventListener("pointercancel",event=>finishDrawingPointer(event,false),{passive:false});
$("presentation").addEventListener("lostpointercapture",event=>finishDrawingPointer(event,false));
const panPointers=new Map();
const boardViewer=$("viewerScroll");
function panCenter(){
 const points=[...panPointers.values()];
 if(!points.length)return null;
 return{
  x:points.reduce((sum,p)=>sum+p.x,0)/points.length,
  y:points.reduce((sum,p)=>sum+p.y,0)/points.length
 };
}
function setPanAnchor(){
 const center=panCenter();
 if(!center||!boardViewer)return;
 panState={x:center.x,y:center.y,left:boardViewer.scrollLeft,top:boardViewer.scrollTop};
}
function finishPanPointer(e){
 if(!panPointers.has(e.pointerId))return;
 panPointers.delete(e.pointerId);
 if(panPointers.size){
  setPanAnchor();
 }else{
  panState=null;
  boardViewer?.classList.remove("pan-dragging");
 }
}
boardViewer.addEventListener("pointerdown",e=>{
 const mousePan=e.pointerType==="mouse"&&(e.button===1||(spacePanDown&&e.button===0));
 const touchOrPenPan=e.pointerType!=="mouse"&&activeTool==="hand"&&e.button===0;
 const handMousePan=e.pointerType==="mouse"&&activeTool==="hand"&&(e.button===0||e.button===1);
 if(!activeFile||(!mousePan&&!touchOrPenPan&&!handMousePan))return;
 e.preventDefault();
 try{boardViewer.setPointerCapture(e.pointerId)}catch(error){}
 panPointers.set(e.pointerId,{x:e.clientX,y:e.clientY});
 setPanAnchor();
 boardViewer.classList.add("pan-dragging");
});
boardViewer.addEventListener("pointermove",e=>{
 if(!panPointers.has(e.pointerId)||!panState)return;
 panPointers.set(e.pointerId,{x:e.clientX,y:e.clientY});
 const center=panCenter();
 if(!center)return;
 boardViewer.scrollLeft=panState.left-(center.x-panState.x);
 boardViewer.scrollTop=panState.top-(center.y-panState.y);
});
boardViewer.addEventListener("pointerup",finishPanPointer);
boardViewer.addEventListener("pointercancel",finishPanPointer);
boardViewer.addEventListener("lostpointercapture",finishPanPointer);
boardViewer.addEventListener("contextmenu",e=>{if(activeFile)e.preventDefault()});

function isBoardEditingTarget(target){
 return !!target?.closest?.('input,textarea,select,button,[contenteditable="true"]');
}
function setSpacePan(active){
 spacePanDown=active;
 if(!boardViewer)return;
 boardViewer.classList.toggle("space-pan-mode",active);
 boardViewer.style.touchAction=(active||activeTool==="hand")?"none":"pan-x pan-y";
}
document.addEventListener("keydown",e=>{
 if(!activeFile||isBoardEditingTarget(e.target))return;
 if((e.code==="Space"||e.key===" ")&&!e.repeat){
  e.preventDefault();
  setSpacePan(true);
  return;
 }
 if(!(e.ctrlKey||e.metaKey)||e.altKey||e.key.toLowerCase()!=="z")return;
 if(activeFile.kind!=="board")return;
 e.preventDefault();
 if(!isTeacher)return toast("بازگردانی تغییرات تخته فقط در اختیار معلم است.");
 socketSend({type:e.shiftKey?"board_redo":"board_undo"});
});
document.addEventListener("keyup",e=>{
 if(e.code==="Space"||e.key===" ")setSpacePan(false);
});
window.addEventListener("blur",()=>setSpacePan(false));
function renderBoardObjects(){
 const wrap=$("docWrap");if(!wrap)return;
 let layer=wrap.querySelector("#boardObjectLayer");
 if(!layer){layer=document.createElement("div");layer.id="boardObjectLayer";layer.className="board-object-layer";wrap.append(layer)}
 layer.replaceChildren();
 boardObjects.filter(o=>String(o.id||"").startsWith(currentContext())).forEach(obj=>{
  const el=document.createElement("div");el.className="board-object "+(obj.kind==="sticky"?"sticky-object":"text-object");
  el.textContent=obj.text||"";el.style.left=(Math.max(0,Math.min(1,Number(obj.x)||0))*100)+"%";
  el.style.top=(Math.max(0,Math.min(1,Number(obj.y)||0))*100)+"%";
  el.style.color=obj.kind==="sticky"?"#604b19":(obj.color||"#2878d0");
  if(obj.kind==="sticky")el.style.background=obj.color||"#fff1a8";
  layer.append(el);
 });
}
function addBoardObject(obj){if(!obj||!obj.id)return;boardObjects=boardObjects.filter(x=>x.id!==obj.id);boardObjects.push(obj);renderBoardObjects()}
$("clearMarks").onclick=()=>{if(!isTeacher)return;socketSend({type:"board_clear"});boardStrokes=[];boardObjects=[];redrawAnnotations();renderBoardObjects();toast("تخته پاک شد.")};
function updateBoardToggleLabel(){
 const isBoard=activeFile?.kind==="board";
 const label=isBoard?(presentationVisible?"پنهان‌کردن تخته":"نمایش تخته"):"فعال‌کردن تخته سفید";
 const menuButton=$("blankBoardBtn");
 const stageButton=$("activateBoardBtn");
 if(menuButton){
  menuButton.textContent="▢ "+label;
  menuButton.setAttribute("aria-pressed",String(isBoard&&presentationVisible));
 }
 if(stageButton){
  stageButton.textContent="✎ "+label;
  stageButton.setAttribute("aria-pressed",String(isBoard&&presentationVisible));
 }
}
function setPresentationVisible(visible,broadcast=true){
 if(broadcast&&!isTeacher)return toast("فقط مدرس می‌تواند نمایش محتوا را برای کلاس تغییر دهد.");
 presentationVisible=!!visible;
 const empty=$("emptyState"),viewer=$("viewerScroll"),tools=$("presentationTools"),player=$("mediaPlayer");
 if(!presentationVisible){
  viewer.hidden=true;tools.hidden=true;player.hidden=true;empty.classList.add("active","hidden-state");
  const strong=empty.querySelector("strong"),span=empty.querySelector("span");
  if(strong)strong.textContent="ارائه موقتاً پنهان شده است";
  if(span)span.textContent="با انتخاب «نمایش تخته» محتوای قبلی دوباره نمایش داده می‌شود.";
  const video=$("sharedVideo");if(video&&!video.paused)video.pause();
 }else{
  empty.classList.remove("hidden-state");
  const strong=empty.querySelector("strong"),span=empty.querySelector("span");
  if(strong)strong.textContent="فضای ارائه آماده است";
  if(span)span.innerHTML="یک عکس، PDF یا ویدئو انتخاب کنید تا در همین قسمت برای همه نمایش داده شود.<br>می‌توانید روی عکس و صفحات PDF یادداشت بنویسید.";
  empty.classList.toggle("active",!activeFile);viewer.hidden=!activeFile;
  player.hidden=!(activeFile&&["video","audio"].includes(activeFile.kind));
 }
 updateBoardToggleLabel();updatePermissionUI();
 if(presentationVisible&&activeFile?.kind==="board")requestAnimationFrame(setBoardSize);
 if(broadcast&&isTeacher)socketSend({type:"presentation_visibility_set",visible:presentationVisible});
}
function showBlankBoard(broadcast=true){
 if(broadcast&&!isTeacher)return toast("تغییر محتوای کلاس فقط در اختیار مدرس است.");
 $("slideStrip").hidden=true;$("slideStripTrack").replaceChildren();
 activeFile={file_id:"board",name:"تخته سفید",kind:"board"};pdfDoc=null;pdfPage=1;zoom=1;
 $("emptyState").classList.remove("active");$("viewerScroll").hidden=false;$("docWrap").replaceChildren();
 $("docWrap").classList.add("board-canvas-wrap");
 $("docWrap").style.width="100%";$("docWrap").style.height="100%";$("docWrap").style.aspectRatio="auto";$("docWrap").style.background="#fff";
 const surface=document.createElement("div");surface.className="board-surface";$("docWrap").append(surface);
 setBoardSize();
 $("contentTitle").textContent="تخته سفید";$("contentHint").textContent="";$("mediaPlayer").hidden=true;
 setPresentationVisible(true,false);setupAnnotationCanvas();updatePermissionUI();
 if(broadcast&&isTeacher)liveSend({type:"show-board"});
}
function toggleBoardPresentation(){
 if(!isTeacher)return toast("فقط مدرس می‌تواند تخته را فعال کند.");
 if(activeFile?.kind==="board")setPresentationVisible(!presentationVisible,true);
 else showBlankBoard(true);
}
$("blankBoardBtn").addEventListener("click",toggleBoardPresentation);
$("activateBoardBtn").addEventListener("click",toggleBoardPresentation);
$("prevPage").onclick=()=>renderPdfPage(pdfPage-1,true);
$("nextPage").onclick=()=>renderPdfPage(pdfPage+1,true);
function applyZoom(){if(!activeFile)return;if(activeFile.kind==="pdf")renderPdfPage(pdfPage,false);else if(activeFile.kind==="image")setDocSize(docNaturalWidth,docNaturalHeight);else if(activeFile.kind==="board")setBoardSize();if($("zoomValue"))$("zoomValue").textContent=Math.round(zoom*100)+"٪"}
function changeZoom(delta){const minZoom=activeFile?.kind==="board"?1:.5;zoom=Math.max(minZoom,Math.min(3,Number((zoom+delta).toFixed(2))));applyZoom()}
function fitZoom(){zoom=1;applyZoom()}
$("zoomIn").onclick=()=>changeZoom(.2);$("zoomOut").onclick=()=>changeZoom(-.2);
function refreshViewerLayout(){if(!activeFile)return;if(activeFile.kind==="pdf")renderPdfPage(pdfPage,false);else if(activeFile.kind==="image")setDocSize(docNaturalWidth,docNaturalHeight);else if(activeFile.kind==="board")setBoardSize()}
window.addEventListener("resize",()=>requestAnimationFrame(refreshViewerLayout));
if(typeof ResizeObserver!=="undefined"){const classroomLayoutObserver=new ResizeObserver(()=>requestAnimationFrame(refreshViewerLayout));classroomLayoutObserver.observe($("presentation"))}
$("playPause").onclick=()=>{const v=$("sharedVideo");if(!v)return;if(!isTeacher)return toast("کنترل پخش با مدرس است.");v.paused?v.play():v.pause()};
$("seekBar").onchange=()=>{const v=$("sharedVideo");if(v&&isTeacher&&v.duration){v.currentTime=(Number($("seekBar").value)/1000)*v.duration;sendVideoSync("pause")}};
$("muteVideo").onclick=()=>{const v=$("sharedVideo");if(v){v.muted=!v.muted;$("muteVideo").textContent=v.muted?"🔇":"🔊"}};
$("copyInvite").onclick=async()=>{const link=location.origin+"/?room="+encodeURIComponent(roomId);try{await navigator.clipboard.writeText(link);toast("لینک دعوت کپی شد.")}catch(e){toast(link)}};
$("fullScreenBtn").onclick=()=>{const el=$("presentation");if(!document.fullscreenElement)el.requestFullscreen?.();else document.exitFullscreen?.()};document.addEventListener("fullscreenchange",()=>requestAnimationFrame(()=>{if(activeFile?.kind==="pdf")renderPdfPage(pdfPage,false);else if(activeFile?.kind==="image"){const img=$("docWrap").querySelector("img");if(img?.naturalWidth)setDocSize(img.naturalWidth,img.naturalHeight);setupAnnotationCanvas()}else if(activeFile?.kind==="board")setBoardSize();else setupAnnotationCanvas()}));
document.querySelectorAll(".side-tabs button[data-tab]").forEach(button=>button.addEventListener("click",()=>openSidePanel(button.dataset.tab)));
$("anonymousInboxToggle").onclick=()=>openSidePanel("interactPanel");
function openSidePanel(panelId){
 const side=$("sidePanel"),room=$("room");
 side.classList.add("mobile-open");
 side.classList.toggle("chat-open",panelId==="chatPanel");
 room.classList.add("panel-open");
 room.classList.toggle("chat-panel-open",panelId==="chatPanel");
 document.querySelectorAll(".side-tabs button[data-tab]").forEach(button=>button.classList.toggle("active",button.dataset.tab===panelId));
 document.querySelectorAll("#sidePanel .panel").forEach(panel=>panel.classList.toggle("active",panel.id===panelId));
 $("panelScrim").hidden=true;
 requestAnimationFrame(refreshViewerLayout);
}
function closeSidePanel(){
 $("sidePanel").classList.remove("mobile-open","chat-open");
 $("room").classList.remove("panel-open","chat-panel-open");
 $("panelScrim").hidden=true;
 requestAnimationFrame(refreshViewerLayout);
}
$("chatToggle").onclick=()=>{$("room").classList.contains("chat-panel-open")?closeSidePanel():openSidePanel("chatPanel")};
$("closeSidePanel").onclick=closeSidePanel;
$("mobilePanelToggle").onclick=()=>{$("room").classList.contains("panel-open")?closeSidePanel():openSidePanel("chatPanel")};
$("panelScrim").onclick=closeSidePanel;


$("showFilesPanel").onclick=()=>{$("filesModal").hidden=false};$("closeFilesPanel").onclick=()=>{$("filesModal").hidden=true};$("filesModal").addEventListener("click",e=>{if(e.target===$("filesModal"))$("filesModal").hidden=true});


function renderAttendance(records){const box=$("attendanceSummary");if(!box)return;box.replaceChildren();const entries=[];Object.entries(records||{}).forEach(([key,value])=>{if(value&&typeof value==="object"&&value.status){entries.push({date:"",record:value})}else if(value&&typeof value==="object"){Object.values(value).forEach(record=>{if(record&&typeof record==="object"&&record.status)entries.push({date:key,record})})}});entries.forEach(({date,record})=>{const item=document.createElement("div");item.className="interaction-item";item.textContent=(date?date+" · ":"")+(record.name||"دانش‌آموز")+" · "+(record.status==="present"?"حاضر":"غایب");box.append(item)});if(!entries.length){const empty=document.createElement("div");empty.className="muted-line";empty.textContent="هنوز سابقه‌ای برای این کلاس ثبت نشده است.";box.append(empty)}}
async function loadAttendanceReport(){if(!isTeacher||!sessionKey)return;try{const r=await fetch("/api/attendance/"+encodeURIComponent(roomId),{headers:{"X-Session-Key":sessionKey}});const data=await r.json().catch(()=>({}));if(!r.ok)throw new Error(data.detail||"دریافت سوابق حضور ناموفق بود.");renderAttendance(data.attendance||{})}catch(e){console.warn("attendance report:",e);toast(e.message||"سوابق حضور دریافت نشد.")}}function addInteractionItem(id,text){const box=$(id);if(!box)return;const item=document.createElement("div");item.className="interaction-item";item.textContent=text;box.prepend(item);while(box.children.length>35)box.lastChild.remove()}
function handleClassEvent(m,participant){const sender=participant?.identity||"",senderIsTeacher=participants.get(sender)?.role==="teacher",senderName=participants.get(sender)?.name||m.name||"یکی از اعضا";if(m.type==="prompt"){if(!senderIsTeacher)return;currentPrompt={id:m.id,text:m.text,options:m.options||[],kind:m.kind};$("studentPromptCard").hidden=false;updatePermissionUI();const interactionTab=document.querySelector('.side-tabs [data-tab="interactPanel"]');if(interactionTab&&!isTeacher)interactionTab.click();$("studentPromptTitle").textContent=(m.kind==="poll"?"نظرسنجی معلم: ":"سؤال معلم: ")+m.text;$("studentAnswer").hidden=!!(m.options&&m.options.length);$("studentPromptOptions").replaceChildren();(m.options||[]).forEach(option=>{const label=document.createElement("label");label.className="prompt-option";const radio=document.createElement("input");radio.type="radio";radio.name="classPromptOption";radio.value=option;label.append(radio,document.createTextNode(option));$("studentPromptOptions").append(label)});classroomFx(m.kind==="poll"?"📊":"❓",m.kind==="poll"?"نظرسنجی جدید معلم":"سؤال تازه‌ای برای کلاس ارسال شد","prompt");toast(m.kind==="poll"?"نظرسنجی جدید معلم":"سؤال جدید معلم");return}if(m.type==="prompt-close"){if(senderIsTeacher){currentPrompt=null;$("studentPromptCard").hidden=true;updatePermissionUI();classroomFx("✓","فعالیت کلاسی بسته شد","prompt");toast("سؤال فعال بسته شد")}return}if(m.type==="answer"&&isTeacher){classroomFx("✍️",(m.name||"دانش‌آموز")+" پاسخ فرستاد","answer");toast("پاسخ جدید از "+(m.name||"دانش‌آموز")+": "+String(m.text||"").slice(0,70));return}if(m.type==="poll-vote"&&isTeacher){classroomFx("📊",(m.name||"دانش‌آموز")+" در نظرسنجی رأی داد","answer");toast("رأی جدید از "+(m.name||"دانش‌آموز")+": "+m.choice);return}if(m.type==="anonymous-question"&&isTeacher){classroomFx("💭","یک سؤال ناشناس دریافت شد","answer");toast("سؤال ناشناس جدید: "+String(m.text||"").slice(0,75));return}if(m.type==="reaction"){classroomFx("✨",senderName+" واکنش نشان داد: "+(m.reaction||"👏"),"reaction");if(isTeacher)toast("واکنش سریع دانش‌آموز: "+m.reaction);return}if(m.type==="raise-hand"){classroomFx("✋",(m.name||senderName)+" دستش را بالا برد","raise");const card=[...document.querySelectorAll(".person-card,.person")].find(el=>el.textContent.includes(m.name||senderName));if(card){card.classList.remove("fx-raised");void card.offsetWidth;card.classList.add("fx-raised");setTimeout(()=>card.classList.remove("fx-raised"),2500)}if(isTeacher)toast((m.name||"دانش‌آموز")+" درخواست اجازه صحبت دارد");return}}function publishPrompt(kind){if(!isTeacher)return;const text=$("promptQuestion").value.trim();if(!text)return toast("متن سؤال را بنویسید.");const options=$("promptOptions").value.split("|").map(x=>x.trim()).filter(Boolean).slice(0,8);if(kind==="poll"&&options.length<2)return toast("برای نظرسنجی حداقل دو گزینه وارد کنید و با | جدا کنید.");if(sendClassEvent({type:"prompt",id:Date.now().toString(36),kind,text,options})){addInteractionItem("incomingAnswers","سؤال جدید ارسال شد: "+text);$("promptQuestion").value="";$("promptOptions").value=""}}
$("publishQuestion").onclick=()=>publishPrompt("question");$("publishPoll").onclick=()=>publishPrompt("poll");$("closePrompt").onclick=()=>{if(sendClassEvent({type:"prompt-close"})){currentPrompt=null;$("studentPromptCard").hidden=true;updatePermissionUI()}};
$("sendStudentAnswer").onclick=()=>{if(!currentPrompt)return;const selected=document.querySelector("input[name=classPromptOption]:checked"),answer=selected?.value||$("studentAnswer").value.trim();if(!answer)return toast("ابتدا پاسخ را وارد یا انتخاب کنید.");const type=currentPrompt.kind==="poll"?"poll-vote":"answer";if(sendClassEvent({type,id:currentPrompt.id,text:answer,choice:answer,name:myName})){toast("پاسخ برای معلم ارسال شد.");$("studentAnswer").value=""}};
$("sendAnonymousQuestion").onclick=()=>{const text=$("anonymousQuestionInput").value.trim();if(!text)return toast("متن سؤال را بنویسید.");const left=120000-(Date.now()-anonymousQuestionAt);if(left>0)return toast("برای ارسال سؤال بعدی "+Math.ceil(left/1000)+" ثانیه صبر کنید.");if(sendClassEvent({type:"anonymous-question",text})){anonymousQuestionAt=Date.now();$("anonymousQuestionInput").value="";toast("سؤال ناشناس برای معلم ارسال شد.")}};
document.querySelectorAll("[data-reaction]").forEach(b=>b.addEventListener("click",()=>{if(sendClassEvent({type:"reaction",reaction:b.dataset.reaction}))toast("واکنش ارسال شد.")}));
async function setupAudioOutputs(){const select=$("audioOutput");if(!select)return;if(!navigator.mediaDevices?.enumerateDevices){select.disabled=true;$("audioOutputNote").textContent="انتخاب خروجی صدا در این مرورگر پشتیبانی نمی‌شود.";return}try{const devices=await navigator.mediaDevices.enumerateDevices(),outputs=devices.filter(d=>d.kind==="audiooutput");select.replaceChildren(new Option("خروجی پیش‌فرض دستگاه",""));outputs.forEach((d,i)=>select.add(new Option(d.label||("خروجی صدا "+(i+1)),d.deviceId)));const sample=document.createElement("audio");if(typeof sample.setSinkId!=="function"){select.disabled=true;$("audioOutputNote").textContent="این دستگاه یا مرورگر امکان تغییر خروجی صدا را ندارد.";return}select.onchange=async()=>{try{await Promise.all([...document.querySelectorAll("audio")].map(a=>a.setSinkId(select.value)));toast("خروجی صدا تغییر کرد.")}catch(e){toast("تغییر خروجی صدا توسط مرورگر مجاز نیست.")}}}catch(e){select.disabled=true;$("audioOutputNote").textContent="فهرست خروجی‌های صدا در دسترس نیست."}}
$("micBtn").onclick=async()=>{if(!mediaRoom||!canPublish)return toast("سرویس صوتی کلاس در دسترس نیست.");try{micOn=!micOn;await mediaRoom.localParticipant.setMicrophoneEnabled(micOn);$("micBtn").classList.toggle("active",micOn);$("micBtn").querySelector(".ico").textContent=micOn?"🎙":"🔇"}catch(e){micOn=!micOn;toast("میکروفون فعال نشد.")}};
$("cameraBtn").onclick=async()=>{if(!mediaRoom||!canPublish)return toast("سرویس صوتی/تصویری کلاس در دسترس نیست.");try{cameraOn=!cameraOn;await mediaRoom.localParticipant.setCameraEnabled(cameraOn);$("cameraBtn").classList.toggle("active",cameraOn);$("cameraBtn").querySelector(".ico").textContent=cameraOn?"📷":"🚫"}catch(e){cameraOn=!cameraOn;toast("دوربین فعال نشد.")}};
$("screenBtn").onclick=async()=>{if(!mediaRoom||!canPublish)return toast("اشتراک صفحه به سرویس رسانه نیاز دارد.");try{screenOn=!screenOn;await mediaRoom.localParticipant.setScreenShareEnabled(screenOn,{audio:true});$("screenBtn").classList.toggle("active",screenOn);$("screenBtn").querySelector(".ico").textContent=screenOn?"⏹":"▣"}catch(e){screenOn=!screenOn;toast("اشتراک صفحه شروع نشد.")}};
async function leaveRoom(){leaving=true;clearTimeout(joinTimer);clearInterval(chatTimer);if(mediaRoom){try{await mediaRoom.disconnect()}catch(e){}mediaRoom=null}if(socket){try{socket.close()}catch(e){}socket=null}if(mediaObjectUrl)URL.revokeObjectURL(mediaObjectUrl);mediaObjectUrl=null;activeFile=null;pdfDoc=null;participants.clear();files.clear();showLobby()}
$("leaveBtn").onclick=leaveRoom;
function openClassMenu(){$("classMenuScrim").hidden=false;$("classMenuToggle").setAttribute("aria-expanded","true");$("classMenuToggle").classList.add("active")}
function closeClassMenu(){$("classMenuScrim").hidden=true;$("classMenuToggle").setAttribute("aria-expanded","false");$("classMenuToggle").classList.remove("active")}
function closeBoardMore(){
 const menu=$("boardMoreMenu"),toggle=$("boardMoreToggle");
 menu.hidden=true;
 menu.style.left="";menu.style.top="";menu.style.width="";menu.style.maxHeight="";
 toggle.setAttribute("aria-expanded","false");
 toggle.classList.remove("active");
}
function positionBoardMore(){
 const menu=$("boardMoreMenu"),toggle=$("boardMoreToggle");
 const rect=toggle.getBoundingClientRect();
 const viewportHeight=window.visualViewport?.height||document.documentElement.clientHeight||window.innerHeight;
 const viewportWidth=window.visualViewport?.width||document.documentElement.clientWidth||window.innerWidth;
 const margin=12,width=Math.min(360,Math.max(260,viewportWidth-margin*2));
 menu.style.width=width+"px";
 menu.style.maxHeight=Math.max(180,viewportHeight-margin*2)+"px";
 const box=menu.getBoundingClientRect();
 const left=Math.max(margin,Math.min(viewportWidth-box.width-margin,rect.right-box.width));
 let top=rect.bottom+8;
 if(top+box.height>viewportHeight-margin)top=Math.max(margin,rect.top-box.height-8);
 menu.style.left=Math.round(left)+"px";
 menu.style.top=Math.round(top)+"px";
}
$("classMenuToggle").onclick=()=>{$("classMenuScrim").hidden?openClassMenu():closeClassMenu()};
$("closeClassMenu").onclick=closeClassMenu;
$("boardMoreToggle").onclick=()=>{
 const menu=$("boardMoreMenu"),toggle=$("boardMoreToggle"),open=menu.hidden;
 closeClassMenu();
 if(open){
  const room=$("room");
  if(menu.parentElement!==room)room.append(menu);
  menu.hidden=false;
  toggle.setAttribute("aria-expanded","true");
  toggle.classList.add("active");
  requestAnimationFrame(positionBoardMore);
 }else closeBoardMore();
};
document.addEventListener("keydown",event=>{if(event.key==="Escape"){closeClassMenu();closeBoardMore();$("audioPanel").hidden=true;closeSidePanel()}});
$("classMenuScrim").addEventListener("click",e=>{if(e.target===$("classMenuScrim"))closeClassMenu()});
document.addEventListener("click",e=>{const menu=$("boardMoreMenu"),toggle=$("boardMoreToggle");if(!menu.hidden&&!menu.contains(e.target)&&!toggle.contains(e.target))closeBoardMore()});
window.addEventListener("resize",()=>{if(!$("boardMoreMenu").hidden)positionBoardMore()},{passive:true});
window.visualViewport?.addEventListener("resize",()=>{if(!$("boardMoreMenu").hidden)positionBoardMore()},{passive:true});
$("soundBtn").onclick=()=>{$("audioPanel").hidden=!$("audioPanel").hidden;closeClassMenu()};
$("closeAudioPanel").onclick=()=>$("audioPanel").hidden=true;
document.querySelectorAll("[data-board-tool]").forEach(btn=>btn.addEventListener("click",()=>{const tool=btn.dataset.boardTool;if(!["select","hand"].includes(tool)&&!boardCanWrite())return toast("معلم هنوز اجازهٔ نوشتن روی تخته را نداده است.");setTool(tool);closeClassMenu();closeBoardMore()}));
$("penColor").addEventListener("input",e=>$("penColor").value=e.target.value);
$("penWidth").addEventListener("input",e=>$("penWidth").value=e.target.value);
$("toggleBoardGrid").onclick=()=>{const surface=$("docWrap").querySelector(".board-surface");if(!surface)return toast("ابتدا تختهٔ سفید را باز کنید.");const on=surface.classList.toggle("grid-on");$("toggleBoardGrid").setAttribute("aria-pressed",String(on));$("toggleBoardGrid").textContent=on?"پنهان‌کردن شبکه":"نمایش شبکه"};
document.querySelectorAll("[data-board-action]").forEach(btn=>btn.addEventListener("click",()=>{const action=btn.dataset.boardAction;if(action==="undo"||action==="redo"){if(!isTeacher)return toast("فقط معلم می‌تواند تاریخچهٔ تخته را تغییر دهد.");socketSend({type:action==="undo"?"board_undo":"board_redo"})}else if(action==="clear")$("clearMarks").click();else if(action==="fit")fitZoom();else if(action==="export")exportBoardImage();closeClassMenu();closeBoardMore()}));
document.querySelectorAll("[data-menu-action]").forEach(btn=>btn.addEventListener("click",()=>{const action=btn.dataset.menuAction;if(action==="files")$("showFilesPanel").click();else if(action==="prev-page")$("prevPage").click();else if(action==="next-page")$("nextPage").click();else if(action==="zoom-in")changeZoom(.2);else if(action==="zoom-out")changeZoom(-.2);else if(action==="zoom-fit")fitZoom();else if(action==="people"||action==="attendance")openSidePanel("peoplePanel");else if(["interactions","question","poll","anonymous"].includes(action))openSidePanel("interactPanel");else if(action==="close-question")$("closePrompt").click();else if(action==="screen-share")$("screenBtn").click();closeClassMenu()}));
function exportBoardImage(){
 const wrap=$("docWrap"),annotation=$("annotationCanvas");
 if(!activeFile||!["board","image","pdf"].includes(activeFile.kind)||!annotation)return toast("محتوای قابل دریافت روی تخته وجود ندارد.");
 const width=Math.max(1,wrap.clientWidth),height=Math.max(1,wrap.clientHeight),output=document.createElement("canvas");output.width=width;output.height=height;
 const ctx=output.getContext("2d");ctx.fillStyle="#fff";ctx.fillRect(0,0,width,height);
 const source=wrap.querySelector("img,.pdf-page");if(source)try{ctx.drawImage(source,0,0,width,height)}catch(e){}
 ctx.drawImage(annotation,0,0,width,height);
 boardObjects.filter(o=>String(o.id||"").startsWith(currentContext())).forEach(o=>{const x=o.x*width,y=o.y*height;ctx.font=(o.kind==="sticky"?"14px":"16px")+" Vazirmatn, Tahoma, sans-serif";if(o.kind==="sticky"){ctx.fillStyle=o.color||"#fff1a8";ctx.fillRect(x,y,Math.min(width*.32,250),60)}ctx.fillStyle=o.kind==="sticky"?"#604b19":(o.color||"#2878d0");String(o.text||"").split("\n").forEach((line,i)=>ctx.fillText(line,x+7,y+22+i*22))});
 output.toBlob(blob=>{if(!blob)return toast("ساخت تصویر ممکن نشد.");const url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download="class-board.png";a.click();setTimeout(()=>URL.revokeObjectURL(url),1200)},"image/png");
}
$("cancelConnect").onclick=()=>{if(socket)socket.close();hideConnect();showLobby()};$("exportAttendance").onclick=async()=>{try{const r=await fetch("/api/attendance/"+encodeURIComponent(roomId)+"/export.csv",{headers:{"X-Session-Key":sessionKey}});if(!r.ok)throw new Error("دریافت گزارش ناموفق بود.");const blob=await r.blob(),url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download="attendance-report.csv";a.click();URL.revokeObjectURL(url)}catch(e){toast(e.message)}};$("printAttendance").onclick=()=>{const box=$("attendanceSummary"),rows=[...box.children].map(x=>"<tr><td>"+x.textContent.replace(/&/g,"&amp;").replace(/</g,"&lt;")+"</td></tr>").join("");const w=window.open("","_blank");if(!w)return toast("مرورگر اجازه بازکردن پنجره چاپ را نداد.");w.document.write("<html lang='fa' dir='rtl'><meta charset='utf-8'><title>گزارش حضور و غیاب</title><style>body{font-family:Tahoma;padding:24px}h2{font-size:20px}table{width:100%;border-collapse:collapse}td{padding:10px;border-bottom:1px solid #ddd}</style><h2>گزارش حضور و غیاب کلاس</h2><table>"+rows+"</table></html>");w.document.close();w.focus();w.print()};
$("openProfileCreate").onclick=()=>showLobbyPage("profileCreatePage");$("openProfileLogin").onclick=()=>showLobbyPage("profileLoginPage");document.querySelectorAll(".back-home").forEach(b=>b.onclick=()=>{document.querySelectorAll(".subpage").forEach(p=>p.hidden=true);document.querySelector(".landing-main").hidden=false});$("profileCreateForm").addEventListener("submit",e=>{e.preventDefault();toast("فرم آماده است؛ ساخت واقعی پروفایل پس از اتصال بک‌اند فعال می‌شود.")});$("profileLoginForm").addEventListener("submit",e=>{e.preventDefault();toast("ورود واقعی پس از اتصال بک‌اند فعال می‌شود.")});$("createBtn").onclick=createClass;$("joinBtn").onclick=joinClass;$("roomInput").addEventListener("keydown",e=>{if(e.key==="Enter")joinClass()});$("nameInput").addEventListener("keydown",e=>{if(e.key==="Enter")createClass()});
const invite=new URLSearchParams(location.search).get("room");if(invite)$("roomInput").value=invite;

/* Homepage reviews: safe text rendering, local-only storage, and a real typewriter intro */
(function(){
 const root=document.getElementById("lobby"),invite=document.getElementById("typedReviewInvite");
 if(!root)return;
 const reduce=(window.matchMedia&&window.matchMedia("(prefers-reduced-motion: reduce)").matches)||document.documentElement.classList.contains("low-motion");
 const phrase="خوشت اومد؟ نظرت رو هم بنویس!";
 if(invite){
  if(reduce){invite.textContent=phrase}
  else{let pos=0;const typeNext=()=>{if(pos<=phrase.length){invite.textContent=phrase.slice(0,pos++);window.setTimeout(typeNext,58)}};typeNext()}
 }
 const form=document.getElementById("reviewForm"),list=document.getElementById("reviewsList");
 if(!form||!list)return;
 const nameInput=document.getElementById("reviewName"),textInput=document.getElementById("reviewText"),count=document.getElementById("reviewCharCount"),countLabel=document.getElementById("reviewCount"),stars=document.getElementById("reviewStars");
 const storageKey="shayan-site-reviews-v1";let rating=5,reviews=[];
 const toPersian=n=>String(n).replace(/[0-9]/g,d=>"۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
 function load(){try{const raw=localStorage.getItem(storageKey);const parsed=raw?JSON.parse(raw):[];reviews=Array.isArray(parsed)?parsed.filter(x=>x&&typeof x.text==="string"&&typeof x.name==="string"&&Number.isInteger(x.rating)).slice(0,30):[]}catch(e){reviews=[]}}
 function setRating(value){rating=value;stars.querySelectorAll("button").forEach(btn=>{const active=Number(btn.dataset.rating)<=rating;btn.classList.toggle("active",active);btn.setAttribute("aria-pressed",String(Number(btn.dataset.rating)===rating))})}
 function render(){list.replaceChildren();countLabel.textContent=toPersian(reviews.length)+" نظر";if(!reviews.length){const empty=document.createElement("div");empty.className="reviews-empty";empty.textContent="هنوز نظری ثبت نشده؛ اولین نفر باش!";list.append(empty);return}
  reviews.slice().reverse().forEach(item=>{const card=document.createElement("article");card.className="review-item";const head=document.createElement("div");head.className="review-item-head";const author=document.createElement("strong");author.className="review-author";author.textContent=item.name;const score=document.createElement("span");score.className="review-rating";score.textContent="★".repeat(Math.max(1,Math.min(5,item.rating)))+"☆".repeat(5-Math.max(1,Math.min(5,item.rating)));head.append(author,score);const message=document.createElement("p");message.className="review-message";message.textContent=item.text;const date=document.createElement("div");date.className="review-date";date.textContent=item.date||"";card.append(head,message,date);list.append(card)})
 }
 stars.addEventListener("click",event=>{const btn=event.target.closest("button[data-rating]");if(btn)setRating(Number(btn.dataset.rating))});
 textInput.addEventListener("input",()=>{count.textContent=toPersian(textInput.value.length)+" / ۳۰۰"});
 form.addEventListener("submit",event=>{event.preventDefault();const text=textInput.value.trim();if(text.length<2){textInput.setCustomValidity("لطفاً یک نظر کوتاه بنویسید.");textInput.reportValidity();textInput.setCustomValidity("");return}
  const name=nameInput.value.trim().slice(0,32)||"مهمان";const now=new Date();const date=now.toLocaleDateString("fa-IR");reviews.push({name,text:text.slice(0,300),rating,date});reviews=reviews.slice(-30);
  try{localStorage.setItem(storageKey,JSON.stringify(reviews))}catch(e){}
  textInput.value="";count.textContent="۰ / ۳۰۰";render();const first=list.querySelector(".review-item");if(first)first.scrollIntoView({block:"nearest",behavior:reduce?"auto":"smooth"});
 });
 load();setRating(5);render();
})();


/* Shared visual feedback and subtle magnetic pointer response */
function classroomFx(icon,label,kind){let layer=$("classFxLayer");if(!layer){layer=document.createElement("div");layer.id="classFxLayer";layer.setAttribute("aria-live","polite");document.body.append(layer)}const item=document.createElement("div");item.className="class-fx "+(kind||"");const glyph=document.createElement("span");glyph.className="fx-icon";glyph.textContent=icon;const copy=document.createElement("span");copy.textContent=label;item.append(glyph,copy);layer.append(item);while(layer.children.length>3)layer.firstElementChild.remove();setTimeout(()=>{item.classList.add("leaving");setTimeout(()=>item.remove(),300)},2350)}
function initMagneticControls(){const selector="button.btn,button.tool-btn,button.small-btn,.side-tabs button,.head-actions button,.tools-group button,.reaction-grid button,.file-actions button,.media-player button";document.addEventListener("pointermove",event=>{if(event.pointerType!=="mouse")return;const btn=event.target.closest?.(selector);if(!btn||btn.disabled)return;const r=btn.getBoundingClientRect(),dx=event.clientX-(r.left+r.width/2),dy=event.clientY-(r.top+r.height/2),distance=Math.hypot(dx,dy);if(distance>95){btn.style.setProperty("--mag-x","0px");btn.style.setProperty("--mag-y","0px");btn.classList.remove("magnetic-near");return}const strength=Math.max(0,1-distance/95),x=Math.max(-5,Math.min(5,dx*.11*strength)),y=Math.max(-5,Math.min(5,dy*.11*strength));btn.style.setProperty("--mag-x",x.toFixed(1)+"px");btn.style.setProperty("--mag-y",y.toFixed(1)+"px");btn.classList.add("magnetic-near")},{passive:true});document.addEventListener("pointerout",event=>{const btn=event.target.closest?.(selector);if(!btn||btn.contains(event.relatedTarget))return;btn.style.setProperty("--mag-x","0px");btn.style.setProperty("--mag-y","0px");btn.classList.remove("magnetic-near")});document.addEventListener("pointerdown",event=>{const btn=event.target.closest?.(selector);if(!btn||btn.disabled)return;btn.classList.add("magnetic-tap");setTimeout(()=>btn.classList.remove("magnetic-tap"),240)},{passive:true})}
let robotIntroTimer=null;
function finishRobotIntro(disableReplay){
 if(robotIntroTimer){clearTimeout(robotIntroTimer);robotIntroTimer=null}
 if(disableReplay){try{localStorage.setItem("shayan-intro-disabled","1")}catch(e){}}
 const intro=$("robotIntro");if(intro){intro.hidden=true;intro.setAttribute("aria-hidden","true")}
 $("lobby").classList.remove("home-intro-active");$("room").classList.remove("room-intro-active");
}
function startRobotIntro(context){
 const intro=$("robotIntro"),lobby=$("lobby"),room=$("room");if(!intro||!lobby||!room)return;
 const reduce=(window.matchMedia&&window.matchMedia("(prefers-reduced-motion: reduce)").matches)||document.documentElement.classList.contains("low-motion");if(reduce)return;
 try{if(localStorage.getItem("shayan-intro-disabled")==="1")return}catch(e){}
 if(robotIntroTimer){clearTimeout(robotIntroTimer);robotIntroTimer=null}
 lobby.classList.remove("home-intro-active");room.classList.remove("room-intro-active");
 intro.hidden=true;intro.setAttribute("aria-hidden","true");void intro.offsetWidth;
 intro.hidden=false;intro.setAttribute("aria-hidden","false");
 const target=context==="home"?lobby:room;
 target.classList.add(context==="home"?"home-intro-active":"room-intro-active");void target.offsetWidth;
  robotIntroTimer=window.setTimeout(()=>finishRobotIntro(false),4300);
}
$("skipRobotIntro").onclick=()=>finishRobotIntro(false);
$("disableRobotIntro").onclick=()=>finishRobotIntro(true);



// Keep the classroom fitted to the visible viewport when the mobile keyboard opens.
(function initVisualViewportLayout(){
 const root=document.documentElement;
 const room=$("room");
 const viewport=window.visualViewport;
 const update=()=>{
  const height=Math.round(viewport?.height||window.innerHeight);
  root.style.setProperty("--app-visual-height",height+"px");
  const keyboardOpen=!!viewport&&window.innerHeight-viewport.height>120;
  room?.classList.toggle("keyboard-open",keyboardOpen);
 };
 update();
 window.addEventListener("resize",update,{passive:true});
 if(viewport){viewport.addEventListener("resize",update,{passive:true});viewport.addEventListener("scroll",update,{passive:true})}
 const input=$("chatInput");
 input?.addEventListener("focus",()=>requestAnimationFrame(()=>{$("chatList").scrollTop=$("chatList").scrollHeight}));
})();

const lowMotion=document.documentElement.classList.contains("low-motion");
if(!lowMotion)initMagneticControls();
setTool("select");
