/** Ephemeral bounded delivery observers; the durable operation row is the authority.
 * No observer creates work, changes an execution deadline, or holds a transaction. */
export class DeliveryWaiters {
  private readonly entries = new Map<string,Map<()=>void,number>>();
  private count=0;
  constructor(private readonly capacity=64,private readonly perOperation=8){}
  // A runtime may end an HTTP request without running its timer, abort
  // callback or finally block. Reclaim expired slots on the next observer
  // access; never schedule a polling loop or touch durable operation state.
  private expire(now=Date.now()):void {
    for(const set of this.entries.values())
      for(const [wake,deadline] of set)if(deadline<=now)wake();
  }
  get size():number{this.expire();return this.count;}
  has(id:string):boolean{this.expire();return this.entries.has(id);}
  notify(id:string):void {
    this.expire();
    for(const wake of this.entries.get(id)?.keys()??[])wake();
  }
  async wait(id:string,ms:number,signal:AbortSignal,recheck:()=>boolean):Promise<void>{
    const now=Date.now();
    this.expire(now);
    if(!Number.isFinite(ms)||ms<=0||signal.aborted||this.count>=this.capacity||
      (this.entries.get(id)?.size??0)>=this.perOperation)return;
    const set=this.entries.get(id)??new Map<()=>void,number>();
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
      // Release shared capacity before touching request-owned resources.
      set.delete(wake);this.count--;
      if(!set.size)this.entries.delete(id);
      // The abandoned request's I/O context may no longer be usable.
      try{if(timer!==undefined)clearTimeout(timer);}catch{/* Slot is already reclaimed. */}
      try{signal.removeEventListener('abort',wake);}catch{/* Dead context cannot reattach this observer. */}
    };
    const wake=()=>{cleanup();resolveWait();};
    set.set(wake,now+ms);this.count++;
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
