//! Single bounded, authenticated ordinary attachment staging lease.
use super::ScopedCacheAccount;
use std::sync::{Mutex,atomic::{AtomicBool,Ordering}};
use zeroize::Zeroizing;
const MAX_SIZE:usize=100*1024*1024-64;
const CHUNK:usize=256*1024;
static STAGE:Mutex<Option<Stage>>=Mutex::new(None);
static FINISHING:AtomicBool=AtomicBool::new(false);
fn current_memory(scope:&ScopedCacheAccount)->Result<(),String>{let token=super::SESSION_TOKEN_CACHE.get_or_init(||Mutex::new(None)).lock().map_err(|_|"Current session unavailable.")?;if token.as_deref().is_none_or(|value|!scope.matches_session(value,&super::api_base().unwrap_or_default())){return Err("Current account changed.".into());}Ok(())}
struct Stage{
    id:String,scope:ScopedCacheAccount,conversation_id:String,filename:String,mime_type:String,expected:usize,
    data:Zeroizing<Vec<u8>>,last_activity:std::time::Instant,
}
impl Stage{
    fn new(scope:ScopedCacheAccount,conversation_id:String,filename:String,mime_type:String,expected:u64)->Result<Self,String>{
        let id=uuid::Uuid::new_v4().to_string();
        let size=usize::try_from(expected).map_err(|_|"Invalid attachment length.")?;
        if size==0||size>MAX_SIZE{return Err("Attachment exceeds the 100 MiB limit.".into());}
        if filename.trim().is_empty()||filename.len()>255||filename.chars().any(|c|c.is_control()||c=='/'||c=='\\'){return Err("Invalid attachment filename.".into());}
        if mime_type.is_empty()||mime_type.len()>128||mime_type.chars().any(char::is_control){return Err("Invalid attachment MIME type.".into());}
        uuid::Uuid::parse_str(&conversation_id).map_err(|_|"Invalid conversation ID.")?;
        Ok(Self{id,scope,conversation_id,filename,mime_type,expected:size,data:Zeroizing::new(Vec::new()),last_activity:std::time::Instant::now()})
    }
    fn matches(&self,id:&str,scope:&ScopedCacheAccount)->bool{self.id==id&&&self.scope==scope}
    fn append(&mut self,offset:u64,chunk:&[u8])->Result<(),String>{
        if chunk.is_empty()||chunk.len()>CHUNK||offset!=self.data.len() as u64{return Err("Invalid attachment chunk order.".into());}
        let next=self.data.len().checked_add(chunk.len()).ok_or("Attachment exceeds declared length.")?;
        if next>self.expected{return Err("Attachment exceeds declared length.".into());}
        if next>self.data.capacity(){
            let cap=next.max(self.data.capacity().saturating_mul(2)).min(self.expected);
            let extra=cap-self.data.len();self.data.try_reserve_exact(extra).map_err(|_|"Attachment staging memory unavailable.")?;
        }
        self.data.extend_from_slice(chunk);self.last_activity=std::time::Instant::now();Ok(())
    }
    fn expired(&self)->bool{self.last_activity.elapsed()>std::time::Duration::from_secs(300)}
    fn ready(&self,conversation:&str,filename:&str,mime:&str,size:u64)->bool{
        self.conversation_id==conversation&&self.filename==filename&&self.mime_type==mime&&self.expected as u64==size&&self.data.len()==self.expected
    }
}
pub(crate) fn begin(scope:ScopedCacheAccount,conversation:String,filename:String,mime:String,size:u64)->Result<String,String>{
    let mut slot=STAGE.lock().map_err(|_|"Attachment staging unavailable.")?;
    current_memory(&scope)?;
    if slot.as_ref().is_some_and(Stage::expired){*slot=None;}
    if FINISHING.load(Ordering::SeqCst)||slot.is_some(){return Err("Another attachment is still being prepared.".into());}
    let stage=Stage::new(scope,conversation,filename,mime,size)?;let id=stage.id.clone();*slot=Some(stage);Ok(id)
}
pub(crate) fn chunk(id:&str,scope:&ScopedCacheAccount,offset:u64,data:&[u8])->Result<(),String>{
    let mut slot=STAGE.lock().map_err(|_|"Attachment staging unavailable.")?;current_memory(scope)?;
    if slot.as_ref().is_some_and(Stage::expired){*slot=None;}
    let stage=slot.as_mut().filter(|v|v.matches(id,scope)).ok_or("Attachment staging unavailable.")?;
    let result=stage.append(offset,data);if result.is_err(){*slot=None;}result
}
pub(crate) struct FinishLease;
impl Drop for FinishLease{fn drop(&mut self){FINISHING.store(false,Ordering::SeqCst);}}
pub(crate) fn finish(id:&str,scope:&ScopedCacheAccount,conversation:&str,filename:&str,mime:&str,size:u64)->Result<(FinishLease,Zeroizing<Vec<u8>>),String>{
    let mut slot=STAGE.lock().map_err(|_|"Attachment staging unavailable.")?;current_memory(scope)?;
    let stage=slot.as_ref().filter(|v|v.matches(id,scope)).ok_or("Attachment staging unavailable.")?;
    if !stage.ready(conversation,filename,mime,size){*slot=None;return Err("Attachment metadata or size changed.".into());}
    if FINISHING.swap(true,Ordering::SeqCst){return Err("Another attachment is finishing.".into());}
    let stage=slot.take().ok_or("Attachment staging unavailable.")?;
    Ok((FinishLease,stage.data))
}
pub(crate) fn cancel(id:&str,scope:&ScopedCacheAccount)->Result<(),String>{
    let mut slot=STAGE.lock().map_err(|_|"Attachment staging unavailable.")?;
    if slot.as_ref().is_some_and(|v|v.matches(id,scope)){*slot=None;}Ok(())
}
pub(crate) fn clear_staged(){if let Ok(mut slot)=STAGE.lock(){*slot=None;}}

/// OCF1 encryption in place avoids a plaintext staging file and two full-file
/// copies. The existing on-wire format and key remain unchanged.
pub(crate) fn encrypt(mut data:Zeroizing<Vec<u8>>)->Result<(Vec<u8>,[u8;32]),String>{
    use ring::{aead::{Aad,LessSafeKey,Nonce,UnboundKey,CHACHA20_POLY1305},rand::{SystemRandom,SecureRandom}};
    let mut key=[0u8;32];let mut nonce=[0u8;12];let rng=SystemRandom::new();
    rng.fill(&mut key).map_err(|_|"Unable to create attachment key.")?;rng.fill(&mut nonce).map_err(|_|"Unable to create attachment nonce.")?;
    let original=data.len();data.try_reserve_exact(32).map_err(|_|"Attachment encryption memory unavailable.")?;
    data.resize(original+16,0);data.copy_within(0..original,16);data[..4].copy_from_slice(b"OCF1");data[4..16].copy_from_slice(&nonce);
    let aead=LessSafeKey::new(UnboundKey::new(&CHACHA20_POLY1305,&key).map_err(|_|"Invalid attachment key.")?);
    let tag=aead.seal_in_place_separate_tag(Nonce::assume_unique_for_key(nonce),Aad::from(b"opencord-file-v1"),&mut data[16..]).map_err(|_|"Unable to encrypt attachment.")?;
    data.extend_from_slice(tag.as_ref());Ok((std::mem::take(&mut *data),key))
}

#[cfg(test)]
mod tests{
    use super::*;
    fn scope(user:&str,token:&str)->ScopedCacheAccount{ScopedCacheAccount{origin:"https://synthetic.example".into(),user_id:user.into(),token_sha256:super::super::transfer_sha256_hex(token.as_bytes())}}
    #[test]
    fn exact_owner_token_metadata_and_offset_are_required(){
        let old=scope("user-a","token-a");let same_new=scope("user-a","token-b");let other=scope("user-b","token-b");
        let conversation=uuid::Uuid::new_v4().to_string();
        let mut stage=Stage::new(old.clone(),conversation.clone(),"fixture.bin".into(),"application/octet-stream".into(),6).unwrap();
        assert!(stage.matches(&stage.id,&old));assert!(!stage.matches(&stage.id,&same_new));assert!(!stage.matches(&stage.id,&other));
        assert!(stage.append(1,b"abc").is_err());stage.append(0,b"abc").unwrap();assert!(stage.append(0,b"abc").is_err());
        assert!(stage.append(3,b"1234").is_err());stage.append(3,b"def").unwrap();
        assert!(!stage.ready(&conversation,"other.bin","application/octet-stream",6));assert!(!stage.ready("other","fixture.bin","application/octet-stream",6));
        assert!(stage.ready(&conversation,"fixture.bin","application/octet-stream",6));
        assert!(Stage::new(old,conversation,"fixture.bin".into(),"application/octet-stream".into(),MAX_SIZE as u64+1).is_err());
    }
    #[test]
    fn in_place_encryption_preserves_existing_wire(){
        let plain=b"synthetic upload attachment";let (wire,key)=encrypt(Zeroizing::new(plain.to_vec())).unwrap();
        assert_eq!(super::super::decrypt_attachment_bytes(&key,&wire).unwrap(),plain);
    }
}
