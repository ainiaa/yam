// Active TUI parser/alternate-screen state cannot be reconstructed from a bounded log tail.
export class TerminalViews<T extends { dispose(): void }> {
 private views = new Map<string, { value: T; running: boolean }>();
 private limit: number;
 private protectedIds = new Set<string>();
 private preservedIds = new Set<string>();
 private admission: {victim:string|null}|null = null;
 constructor(limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Terminal limit must be positive");
  this.limit = limit;
 }
 get all() { return [...this.views.values()].map(entry => entry.value); }
 get size() { return this.views.size; }
 get canOpen() { return !this.admission && (this.size < this.limit || [...this.views].some(([id,entry]) => !entry.running && !this.isProtected(id))); }
 reserveAdmission(eligible: (value:T)=>boolean = ()=>true) {
  if(!this.canOpen)return false;
  const victim=this.size>=this.limit?[...this.views].find(([id,entry])=>!entry.running&&!this.isProtected(id)&&eligible(entry.value))?.[0]:null;
  if(this.size>=this.limit&&!victim)return false;
  this.admission={victim:victim??null};return true;
 }
 releaseAdmission() {this.admission=null;}
 setProtected(ids:readonly (string|null)[]) {
  if(this.admission?.victim && ids.includes(this.admission.victim))throw Error("A session is starting. This cached view is reserved until attachment finishes.");
  this.protectedIds=new Set(ids.filter((id):id is string=>!!id));
 }
 preserveLayout(ids:readonly string[]) { this.preservedIds=new Set(ids); }
 isPreserved(id:string) { return this.preservedIds.has(id); }
 private isProtected(id:string) { return this.protectedIds.has(id)||this.isPreserved(id); }
 get(id: string) { return this.views.get(id)?.value; }
 open(id: string, running: boolean, create: () => T): T {
  if (!id) throw new Error("Terminal session ID is required");
  const existing = this.views.get(id);
  if (existing) {
   this.views.delete(id); this.views.set(id, existing);
   existing.running = running;
   return existing.value;
  }
  const victim = this.size >= this.limit ? [...this.views].find(([id, entry]) => !entry.running && !this.isProtected(id) && (!this.admission?.victim || id===this.admission.victim)) : undefined;
  if (this.size >= this.limit && !victim) throw new Error("Terminal limit reached. Stop an open session before opening another; live terminal state is preserved.");
  const value = create();
  if (victim) { victim[1].value.dispose(); this.views.delete(victim[0]); }
  this.views.set(id, { value, running });
  return value;
 }
 setRunning(id: string, running: boolean) { const entry = this.views.get(id); if (entry) entry.running = running; }
 retain(keep: (value: T) => boolean) {
  for (const [id, entry] of this.views) {
   if (id!==this.admission?.victim && !keep(entry.value)) { entry.value.dispose(); this.views.delete(id); }
  }
 }
 clear() { for (const entry of this.views.values()) entry.value.dispose(); this.views.clear();this.preservedIds.clear();this.admission=null; }
}
