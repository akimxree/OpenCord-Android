import { useEffect, useRef, useState } from 'react';
import { Download, Eye, File, FileImage, Film, LockKeyhole, Mic, Paperclip, RefreshCw, X } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { Modal } from '../../components/ui';
import { MediaPlayer } from '../../components/ui/MediaPlayer';
import { isDeferredRecordedVideo, loadRecordedVideo } from './recordedVideo';
import { t, localizeError } from '../../localization';
import { formatBytes, formatMessageDate, type Attachment } from './types';
import './attachment-gallery.css';

export type GalleryTab = 'all' | 'media' | 'audio' | 'files';
type GalleryItem = { attachment: Attachment; senderId: string; messageCreatedAt: string; available: boolean };
type GalleryPage = { items: GalleryItem[]; nextCursor: string | null };
type Props = { conversationId:string; accountId:string; contactName:string; initialTab:GalleryTab; isCurrent:()=>boolean; onClose:()=>void };

function mediaKind(mime:string):'image'|'video'|'audio'|'file' {
  return mime.startsWith('image/')?'image':mime.startsWith('video/')?'video':mime.startsWith('audio/')?'audio':'file';
}

export function AttachmentGallery({conversationId,accountId,contactName,initialTab,isCurrent,onClose}:Props) {
  const [tab,setTab]=useState<GalleryTab>(initialTab);
  const [items,setItems]=useState<GalleryItem[]>([]);
  const [cursor,setCursor]=useState<string|null>(null);
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState('');
  const [preview,setPreview]=useState<{url:string;item:GalleryItem}|null>(null);
  useEffect(()=>()=>{if(preview?.url.startsWith('blob:'))URL.revokeObjectURL(preview.url);},[preview?.url]);
  const [busy,setBusy]=useState<string|null>(null);
  const [notice,setNotice]=useState('');
  const generation=useRef(0);const mounted=useRef(false);const currentRef=useRef(isCurrent);currentRef.current=isCurrent;
  const loadingRef=useRef(false);const busyRef=useRef(false);
  const valid=(epoch:number)=>mounted.current&&generation.current===epoch&&currentRef.current();
  const load=async (next:string|null,reset=false)=>{
    if(loadingRef.current&&!reset)return;
    const epoch=++generation.current;loadingRef.current=true;setLoading(true);setError('');setNotice('');
    if(reset){setItems([]);setCursor(null);setPreview(null);setBusy(null);busyRef.current=false;}
    try {
      const result=await invoke<GalleryPage>('conversation_attachments_list',{conversationId,accountId,cursor:next});
      if(!valid(epoch))return;
      if(!result||!Array.isArray(result.items))throw Error(t('gallery.loadError'));
      setItems(previous=>{
        const combined=reset?result.items:[...previous,...result.items];return Array.from(new Map(combined.map(item=>[item.attachment.id,item])).values());
      });
      setCursor(result.nextCursor&&result.nextCursor!==next?result.nextCursor:null);
    }catch(error){if(valid(epoch))setError(localizeError(String(error)));}
    finally{if(valid(epoch)){loadingRef.current=false;setLoading(false);}}
  };
  useEffect(()=>{
    mounted.current=true;loadingRef.current=false;void load(null,true);
    return ()=>{mounted.current=false;generation.current+=1;loadingRef.current=false;busyRef.current=false;};
  },[conversationId,accountId]);
  const openPreview=async(item:GalleryItem)=>{
    if(!item.available||busyRef.current||!currentRef.current())return;
    const epoch=generation.current;busyRef.current=true;setBusy(item.attachment.id);setError('');setNotice('');setPreview(null);
    try{
      const deferred=isDeferredRecordedVideo(item.attachment);
      const data=deferred?await loadRecordedVideo(item.attachment,accountId):await invoke<string>('attachments_preview',{attachmentId:item.attachment.id,mimeType:item.attachment.mimeType,accountId});
      if(!valid(epoch)){if(deferred)URL.revokeObjectURL(data);return;}
      if(typeof data!=='string'||!data.startsWith(deferred?'blob:':'data:'))throw Error(t('gallery.previewError'));
      setPreview({url:data,item});
    }catch(error){if(valid(epoch))setNotice(localizeError(String(error)));}
    finally{if(valid(epoch)){busyRef.current=false;setBusy(null);}}
  };
  const download=async(item:GalleryItem)=>{
    if(!item.available||busyRef.current||!currentRef.current())return;
    const epoch=generation.current;busyRef.current=true;setBusy(item.attachment.id);setNotice('');
    try{
      const saved=await invoke<boolean>('attachments_download',{attachmentId:item.attachment.id,filename:item.attachment.originalFilename,accountId});
      if(valid(epoch)&&saved)setNotice(t('toast.fileSaved',{name:item.attachment.originalFilename}));
    }catch(error){if(valid(epoch))setNotice(localizeError(String(error)));}
    finally{if(valid(epoch)){busyRef.current=false;setBusy(null);}}
  };
  const filtered=items.filter(item=>{
    if(tab==='all')return true;
    if(!item.available)return false;
    const kind=mediaKind(item.attachment.mimeType);
    return tab==='media'?kind==='image'||kind==='video':tab==='audio'?kind==='audio':kind==='file';
  });
  const tabs:GalleryTab[]=['all','media','audio','files'];
  return <Modal title={t('gallery.title')} description={contactName} icon={<Paperclip size={20}/>} closeLabel={t('common.close')} onClose={onClose} className="attachment-gallery-dialog" size="lg">
    <div className="attachment-gallery">
      <div className="gallery-toolbar">
        <div className="gallery-tabs" role="tablist" aria-label={t('gallery.title')}>
          {tabs.map(value=><button type="button" className={'gallery-tab'+(tab===value?' gallery-tab--active':'')} role="tab" aria-selected={tab===value} key={value} onClick={()=>{setTab(value);setPreview(null);}}>{t(('gallery.tab.'+value) as 'gallery.tab.all'|'gallery.tab.media'|'gallery.tab.audio'|'gallery.tab.files')}</button>)}
        </div>
        <button type="button" className="gallery-icon-button" aria-label={t('gallery.refresh')} title={t('gallery.refresh')} disabled={loading||!!busy} onClick={()=>void load(null,true)}><RefreshCw size={17}/></button>
      </div>
      <p className="gallery-summary" aria-live="polite">{cursor?t('gallery.loaded',{count:items.length}):t('gallery.total',{count:items.length})}</p>
      {preview && <section className="gallery-preview" aria-label={t('gallery.preview')}>
        <div className="gallery-preview-head"><strong>{preview.item.attachment.originalFilename}</strong><button className="gallery-icon-button" type="button" aria-label={t('common.close')} onClick={()=>setPreview(null)}><X size={18}/></button></div>
        {mediaKind(preview.item.attachment.mimeType)==='image'?<img src={preview.url} alt={preview.item.attachment.originalFilename}/>:<MediaPlayer src={preview.url} kind={mediaKind(preview.item.attachment.mimeType)==='audio'?'audio':'video'} label={preview.item.attachment.originalFilename}/>}
      </section>}
      {error && <div className="gallery-error" role="alert"><span>{error}</span><button className="oc-btn" onClick={()=>void load(cursor,items.length===0)}>{t('gallery.retry')}</button></div>}
      {notice && <p className="gallery-notice" role="status">{notice}</p>}
      <div className="gallery-list" role="tabpanel">
        {filtered.map(item=>{
          const attachment=item.attachment;const kind=mediaKind(attachment.mimeType);
          const Icon=!item.available?LockKeyhole:kind==='image'?FileImage:kind==='video'?Film:kind==='audio'?Mic:File;
          const previewable=item.available&&kind!=='file'&&(attachment.sizeBytes<=20*1024*1024||isDeferredRecordedVideo(attachment));
          return <div key={attachment.id} className="gallery-row" data-attachment-id={attachment.id}>
            <span className="gallery-row-icon"><Icon size={20}/></span>
            <div className="gallery-row-info"><strong title={item.available?attachment.originalFilename:undefined}>{item.available?attachment.originalFilename:t('gallery.unavailable')}</strong><small>{item.available?formatBytes(attachment.sizeBytes)+' · '+(Number.isFinite(Date.parse(item.messageCreatedAt||attachment.createdAt))?formatMessageDate(item.messageCreatedAt||attachment.createdAt):""):t('gallery.keyUnavailable')}</small></div>
            {previewable&&<button type="button" className="gallery-icon-button" aria-label={t('gallery.previewNamed',{name:attachment.originalFilename})} title={t('gallery.preview')} disabled={!!busy||loading} onClick={()=>void openPreview(item)}><Eye size={18}/></button>}
            {item.available&&<button type="button" className="gallery-icon-button" aria-label={t('chat.downloadNamed',{name:attachment.originalFilename})} title={t('chat.downloadFile')} disabled={!!busy||loading} onClick={()=>void download(item)}><Download size={18}/></button>}
          </div>;
        })}
        {!loading&&!filtered.length&&!error&&<div className="gallery-empty"><Paperclip size={24}/><span>{cursor?t('gallery.noMatchesLoaded'):t('gallery.empty')}</span></div>}
      </div>
      {loading&&<p role="status" className="gallery-loading">{t('common.loading')}</p>}
      {cursor&&<button type="button" className="oc-btn gallery-more" disabled={loading||!!busy} onClick={()=>void load(cursor)}>{t('gallery.loadMore')}</button>}
    </div>
  </Modal>;
}