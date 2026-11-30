"""Normalize the two documented native/SDK admin-link response envelopes in memory."""
def native_magic_link(body):
    if not isinstance(body,dict):raise ValueError('native_link_shape')
    props=body.get('properties') or {}
    if not isinstance(props,dict):raise ValueError('native_link_properties')
    user=body.get('user',body)
    hashed=body.get('hashed_token') or props.get('hashed_token')
    kind=body.get('verification_type') or props.get('verification_type')
    if not isinstance(user,dict) or not isinstance(hashed,str) or not hashed or kind!='magiclink':
        raise ValueError('native_magic_link_required')
    return user,hashed
