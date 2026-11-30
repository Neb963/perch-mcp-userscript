/** Ephemeral bounded delivery observers; the durable operation row is the authority.
 * No observer creates work, changes an execution deadline, or holds a transaction. */
export class DeliveryWaiters {
  private readonly entries = new Map<string,Set<()=>void>>();
  private count=0;
  constructor(private readonly capacity=64,private readonly perOperation=8){}
  get size():number{return this.count;}
  has(id:string):boolean{return this.entries.has(id);}
  notify(id:string):void {
    for(const wake of this.entries.get(id)??[])wake();
  }
  async wait(id:string,ms:number,signal:AbortSignal,recheck:()=>boolean):Promise<void>{
    if(ms<=0||signal.aborted||this.count>=this.capacity||
      (this.entries.get(id)?.size??0)>=this.perOperation)return;
    const set=this.entries.get(id)??new Set<()=>void>();
    this.entries.set(id,set);
    let timer:ReturnType<typeof setTimeout>|undefined;
    let finished=false;
    let resolveWait!:()=>void;
    const promise=new Promise<void>(resolve=>{resolveWait=resolve;});
    // Release capacity synchronously: a disconnected request may never
    // resume its async continuation. Cleanup is idempotent on every path.
    const cleanup=()=>{
      if(finished)return;
      finished=true;
      if(timer!==undefined)clearTimeout(timer);
      signal.removeEventListener('abort',wake);
      set.delete(wake);this.count--;
      if(!set.size)this.entries.delete(id);
    };
    const wake=()=>{cleanup();resolveWait();};
    set.add(wake);this.count++;
    try {
      signal.addEventListener('abort',wake,{once:true});
      timer=setTimeout(wake,ms);
      // Subscribe first, then inspect the durable row. No missed commit
      // between the initial caller read and subscription.
      if(signal.aborted||recheck())wake();
      await promise;
    } finally {
      cleanup();
    }
  }
}
