import {useLayoutEffect,useRef,useState} from 'react';
import {Reply,X} from 'lucide-react';
type ReplyPreview={id:string;text:string};
/** Keep the old row only during its short exit; never retain it across chats. */
export function ComposerReplyTransition({target,scope,title,cancelLabel,onCancel}:{target:ReplyPreview|null;scope:string;title:string;cancelLabel:string;onCancel:()=>void}){
 const [displayed,setDisplayed]=useState<ReplyPreview|null>(null),[open,setOpen]=useState(false);
 const previousScope=useRef(scope),visible=useRef(false),shown=useRef<ReplyPreview|null>(null);
 useLayoutEffect(()=>{
  let first=0,second=0,timer=0;const reduce=matchMedia('(prefers-reduced-motion: reduce)').matches;
  if(previousScope.current!==scope){previousScope.current=scope;shown.current=null;visible.current=false;setDisplayed(null);setOpen(false);}
  if(target){shown.current=target;setDisplayed(target);
   if(reduce){visible.current=true;setOpen(true);}
   else if(!visible.current){setOpen(false);first=requestAnimationFrame(()=>{second=requestAnimationFrame(()=>{visible.current=true;setOpen(true);});});}
  }else if(shown.current){visible.current=false;setOpen(false);if(reduce){shown.current=null;setDisplayed(null);}else timer=window.setTimeout(()=>{shown.current=null;setDisplayed(null);},190);}
  return()=>{cancelAnimationFrame(first);cancelAnimationFrame(second);window.clearTimeout(timer);};
 },[scope,target?.id,target?.text]);
 if(!displayed)return null;
 return <div className="composer-reply-slot" data-open={open?'true':'false'} aria-hidden={!open}><div className="composer-reply-clip"><div className="composer-reply-banner"><Reply size={14}/><span><b>{title}</b><small>{displayed.text}</small></span><button type="button" tabIndex={open?0:-1} disabled={!open} aria-label={cancelLabel} onClick={onCancel}><X size={14}/></button></div></div></div>;
}