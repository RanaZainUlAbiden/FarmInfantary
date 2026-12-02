import {Component,OnInit,OnDestroy,ChangeDetectorRef,ElementRef} from '@angular/core';
import {CommonModule} from '@angular/common';
import {FormsModule} from '@angular/forms';
import {AuthService} from '../shared/services/auth.service';
import {PasswordFieldComponent} from '../shared/components/password-field/password-field.component';
import {AdminApi} from './admin-api.service';
import {BUSINESS_BUNDLES,businessBundle,businessBundleLabel} from '../shared/utils/business-modules';
@Component({selector:'app-admin',standalone:true,imports:[CommonModule,FormsModule,PasswordFieldComponent],templateUrl:'./admin.component.html',styleUrl:'./admin.component.scss'})
export class AdminComponent implements OnInit,OnDestroy {
 root=false;busy=false;error='';message='';view='farms';farms:any[]=[];users:any[]=[];events:any[]=[];catalogue:any[]=[];
 selected:any=null;draft:any={};selectedUser:any=null;grants:any[]=[];pendingStatus='active';invalid=new Set<string>();
 newFarm=false;staffSeats=0;deleteConfirm='';farmName='';businessType='broiler_distribution';ownerName='';ownerPassword='';staffName='';staffPassword='';replacementPassword='';
 farmMore=false;userMore=false;auditMore=false;private destroyed=false;
 businessBundles=BUSINESS_BUNDLES;businessBundleLabel=businessBundleLabel;
 currentPassword='';newDeleteCode='';deleteConfigured=false;
 constructor(public auth:AuthService,private api:AdminApi,private cdr:ChangeDetectorRef,private host:ElementRef<HTMLElement>){}
 ngOnDestroy(){this.destroyed=true;this.newToken='';this.ownerPassword=this.staffPassword=this.replacementPassword=this.currentPassword=this.newDeleteCode='';}
 render(){if(!this.destroyed)this.cdr.detectChanges();}
 async ngOnInit(){this.root=this.auth.getCurrentUser()?.role==='super_admin';if(this.root)this.view='overview';await this.refresh();if(this.root)await this.tab('overview');}
 private async read(path:string){const r=await this.api.request('GET',path);if(!r.success)throw new Error(r.error);return r;}
 async task(work:()=>Promise<void>,success='') {
  if(this.busy)return;this.busy=true;this.error='';this.message='';this.render();
  try{await work();this.message=success;}catch(e:any){this.error=e.message||'Could not complete the request.';}
  finally{this.busy=false;this.render();}
 }
 private async mutation(method:string,path:string,body:unknown){const r=await this.api.request(method,path,body);if(!r.success)throw new Error(r.error);return r;}
 async refresh(){await this.task(async()=>{
  this.selectedUser=null;
  if(this.root){this.farms=(await this.read('/api/admin/farms')).farms;this.farmMore=this.farms.length===50;this.catalogue=(await this.read('/api/admin/permissions')).permissions;
   if(this.selected)await this.loadFarm((await this.read('/api/admin/farms/'+this.selected.farm_id)).farm);
  }else{const r=await this.read('/api/account/staff');this.selected=r.farm;this.users=r.users;this.userMore=r.users.length===50;this.deleteConfigured=(await this.read('/api/account/delete-code')).configured;}
 });}
 // ── Platform: what is running, backups, sign-ins, filtered history, upgrade controls ──
 deleteNoBackup=false;status:any=null;maintenance:any={notice:'',pauseEntries:false};backups:any=null;security:any=null;securityHours=24;
 auditActions:string[]=[];filter={action:'',farmId:'',from:'',to:''};newToken='';noticeDraft='';pauseDraft=false;signOutFarm='';
 /** What the person sees for each backup state. */
 backupText(level:string){return ({none:'No backup has been reported yet.',ok:'Backups are running.',stale:'The last backup is getting old.',failing:'The last backup failed.'} as any)[level]||'';}
 hours(v:number|null){return v===null||v===undefined?'never':v<1?'less than an hour ago':v+' hour'+(v===1?'':'s')+' ago';}
 private auditQuery(before?:number){const q=new URLSearchParams();for(const [k,v] of Object.entries(this.filter))if(v)q.set(k,String(v));if(before)q.set('before',String(before));const s=q.toString();return '/api/admin/audit'+(s?'?'+s:'');}
 async loadAudit(){await this.task(async()=>{const r=await this.read(this.auditQuery());this.events=r.events;this.auditActions=r.actions??[];this.auditMore=this.events.length===50;});}
 async tab(value:string){if(this.busy)return;this.view=value;this.newToken='';this.render();
  if(value==='audit')await this.loadAudit();
  if(value==='overview')await this.task(async()=>{const s=await this.read('/api/admin/status');this.status=s.status;this.maintenance=s.maintenance;this.backups=await this.read('/api/admin/backups');this.security=await this.read('/api/admin/security?hours='+this.securityHours);});
  if(value==='controls')await this.task(async()=>{const s=await this.read('/api/admin/status');this.maintenance=s.maintenance;this.noticeDraft=s.maintenance.notice;this.pauseDraft=s.maintenance.pauseEntries;this.backups=await this.read('/api/admin/backups');});}
 async saveMaintenance(){if(this.noticeDraft.length>300){this.error='Keep the message to 300 characters.';return;}
  await this.task(async()=>{const r=await this.mutation('PUT','/api/admin/maintenance',{notice:this.noticeDraft,pauseEntries:this.pauseDraft});this.maintenance=r.maintenance??{notice:this.noticeDraft,pauseEntries:this.pauseDraft};},this.pauseDraft?'Saved. Entries are paused for everyone.':'Saved.');}
 async forceSignOut(){const all=!this.signOutFarm;if(!all&&!/^[0-9]+$/.test(this.signOutFarm)){this.error='Pick a business, or leave it empty to sign everyone out.';return;}
  if(all&&!window.confirm('Sign out everyone except you?'))return;
  await this.task(async()=>{const r=await this.mutation('POST','/api/admin/sign-out',all?{}:{farmId:Number(this.signOutFarm)});this.message=r.users+' people were signed out.';},'');}
 async makeToken(){await this.task(async()=>{this.newToken=(await this.mutation('POST','/api/admin/backup-token',{})).token;this.backups=await this.read('/api/admin/backups');},'New backup key created. Copy it now. It is shown only once.');}
 async revokeToken(){await this.task(async()=>{await this.mutation('POST','/api/admin/backup-token/revoke',{});this.newToken='';this.backups=await this.read('/api/admin/backups');},'The backup key was turned off.');}
 private async loadFarm(f:any){this.deleteConfirm='';this.deleteNoBackup=false;this.selected={...f};this.draft={farmName:f.farm_name,businessType:businessBundle(f.business_type),status:f.status,seatLimit:f.staff_seat_limit,allowStaffCreation:f.can_admin_add_staff===1,expectedVersion:f.admin_version};
  this.selectedUser=null;this.users=(await this.read(`/api/admin/farms/${f.farm_id}/users`)).users;this.userMore=this.users.length===50;}
 async selectFarm(f:any){await this.task(()=>this.loadFarm(f));this.focus('farm-editor-title');}
 focus(id:string){this.render();this.host.nativeElement.querySelector<HTMLElement>('#'+id)?.focus();}
 showCreate(){this.newFarm=!this.newFarm;this.invalid.clear();this.render();if(this.newFarm)this.focus('new-farm-name');}
 private validate(checks:Array<[string,boolean,string]>):boolean {
  this.invalid=new Set(checks.filter(([,valid])=>!valid).map(([id])=>id));const first=checks.find(([,valid])=>!valid);
  if(first){this.error=first[2];this.focus(first[0]);return false;}return true;
 }
 private validName(value:string){return /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/.test(value.trim());}
 private validPassword(value:string){return [...value].length>=1&&[...value].length<=128;}
 async createFarm(){if(!this.validate([['new-farm-name',!!this.farmName.trim()&&this.farmName.trim().length<=100,'Enter a farm name of 1 to 100 characters.'],['new-owner-name',this.validName(this.ownerName),'Enter a username of 3 to 64 letters, numbers, dots, underscores or hyphens.'],['new-owner-password',this.validPassword(this.ownerPassword),'Use a password of 1 to 128 characters.'],['new-staff-seats',Number.isSafeInteger(this.staffSeats)&&this.staffSeats>=0&&this.staffSeats<=1000000,'Enter how many staff accounts the owner may create (0 or more).']]))return;
  await this.task(async()=>{try{const r=await this.mutation('POST','/api/admin/farms',{farmName:this.farmName,businessType:this.businessType,username:this.ownerName,password:this.ownerPassword,staffSeats:this.staffSeats});this.farms=(await this.read('/api/admin/farms')).farms;this.farmMore=this.farms.length===50;await this.loadFarm(this.farms.find(f=>f.farm_id===r.farmId));this.newFarm=false;this.farmName=this.ownerName='';}finally{this.ownerPassword='';}},'Farm and administrator created.');
  if(!this.error)this.focus('farm-editor-title');
 }
 async saveFarm(){if(!this.validate([['farm-name',!!this.draft.farmName?.trim()&&this.draft.farmName.trim().length<=100,'Enter a farm name.'],['seat-limit',Number.isSafeInteger(this.draft.seatLimit)&&this.draft.seatLimit>=0,'Enter a whole number of staff accounts (0 or more).']]))return;this.draft.allowStaffCreation=this.draft.seatLimit>0;
  await this.task(async()=>{await this.mutation('PUT',`/api/admin/farms/${this.selected.farm_id}`,this.draft);const f=(await this.read('/api/admin/farms/'+this.selected.farm_id)).farm;this.farms=this.farms.map(x=>x.farm_id===f.farm_id?f:x);await this.loadFarm(f);},'Farm settings saved.');}
 /** Permanent. The server re-checks the typed name and the revision, so this only guards against slips. */
 async deleteFarm(){
  if(!this.selected)return;
  if(this.deleteConfirm.trim()!==this.selected.farm_name){this.invalid=new Set(['delete-confirm']);this.error='Type the farm name exactly to confirm.';this.focus('delete-confirm');return;}
  const id=this.selected.farm_id,name=this.selected.farm_name,version=this.selected.admin_version,confirmName=this.deleteConfirm;
  await this.task(async()=>{await this.mutation('POST',`/api/admin/farms/${id}/delete`,{confirmName,expectedVersion:version,...(this.deleteNoBackup?{withoutBackup:true}:{})});
   this.farms=this.farms.filter(x=>x.farm_id!==id);this.selected=null;this.selectedUser=null;this.users=[];this.deleteConfirm='';this.deleteNoBackup=false;this.invalid.clear();},`Farm "${name}" was permanently deleted.`);
 }
 async createStaff(){if(!this.validate([['new-staff-name',this.validName(this.staffName),'Enter a valid staff username.'],['new-staff-password',this.validPassword(this.staffPassword),'Use a staff password of 1 to 128 characters.']]))return;
  await this.task(async()=>{try{await this.mutation('POST',this.root?`/api/admin/farms/${this.selected.farm_id}/staff`:'/api/account/staff',{username:this.staffName,password:this.staffPassword});this.staffName='';await this.reloadUsers();}finally{this.staffPassword='';}},'Staff account created.');}
 private async reloadUsers(){this.selectedUser=null;if(this.root){const f=(await this.read('/api/admin/farms/'+this.selected.farm_id)).farm;this.farms=this.farms.map(x=>x.farm_id===f.farm_id?f:x);await this.loadFarm(f);}
  else{const r=await this.read('/api/account/staff');this.selected=r.farm;this.users=r.users;this.userMore=r.users.length===50;}}
 async selectUser(u:any){await this.task(async()=>{this.selectedUser={...u};this.pendingStatus=u.status;this.replacementPassword='';
  if(u.role==='staff'){const r=await this.read(`/api/admin/users/${u.user_id}/permissions`);this.selectedUser=r.user;this.pendingStatus=r.user.status;this.grants=this.catalogue.map(c=>{const g=r.grants.find((x:any)=>x.permission_key===c.permission_key);return {...c,view:g?.can_view===1,create:g?.can_create===1,edit:g?.can_edit===1,delete:g?.can_delete===1};});}
 });this.focus('user-editor-title');}
 toggleGrant(g:any,flag:string,event:Event){g[flag]=(event.target as HTMLInputElement).checked;if(flag==='view'&&!g.view)g.create=g.edit=g.delete=false;if(flag!=='view'&&g[flag])g.view=true;this.render();}
 async savePermissions(){await this.task(async()=>{await this.mutation('PUT',`/api/admin/users/${this.selectedUser.user_id}/permissions`,{expectedVersion:this.selectedUser.auth_version,grants:this.grants.map(g=>({key:g.permission_key,view:g.view,create:g.create,edit:g.edit,delete:g.delete}))});await this.reloadUsers();},'Permissions saved. Changed permissions sign the staff user out.');}
 async saveStatus(){await this.task(async()=>{await this.mutation('PUT',`/api/admin/users/${this.selectedUser.user_id}/status`,{expectedVersion:this.selectedUser.auth_version,status:this.pendingStatus});await this.reloadUsers();},'User status saved.');}
 async resetPassword(){if(!this.validate([['replacement-password',this.validPassword(this.replacementPassword),'Use a new password of 1 to 128 characters.']]))return;
  await this.task(async()=>{try{await this.mutation('POST',`/api/admin/users/${this.selectedUser.user_id}/password`,{expectedVersion:this.selectedUser.auth_version,password:this.replacementPassword});await this.reloadUsers();}finally{this.replacementPassword='';}},'Password changed. Existing sessions have ended.');}
 async more(kind:string){await this.task(async()=>{
  if(kind==='farms'){const r=await this.read('/api/admin/farms?before='+this.farms.at(-1).farm_id);this.farms.push(...r.farms);this.farmMore=r.farms.length===50;}
  if(kind==='users'){const r=await this.read((this.root?`/api/admin/farms/${this.selected.farm_id}/users`:'/api/account/staff')+'?before='+this.users.at(-1).user_id);this.users.push(...r.users);this.userMore=r.users.length===50;}
  if(kind==='audit'){const r=await this.read(this.auditQuery(this.events.at(-1).event_id));this.events.push(...r.events);this.auditMore=r.events.length===50;}
 });}
 async logout(){await this.auth.logout();}
 async configureDeleteCode(){if(!this.validate([['security-password',!!this.currentPassword,'Enter your current account password.'],['security-delete-code',[...this.newDeleteCode].length>=8&&[...this.newDeleteCode].length<=128,'Use a delete code of 8 to 128 characters.']]))return;
  await this.task(async()=>{try{await this.mutation('PUT','/api/account/delete-code',{currentPassword:this.currentPassword,newCode:this.newDeleteCode});this.deleteConfigured=true;}finally{this.currentPassword=this.newDeleteCode='';}},'Delete code saved. Previous delete confirmations have expired.');}
 onEnter(event:Event){if((event as KeyboardEvent).isComposing)event.preventDefault();}
}
