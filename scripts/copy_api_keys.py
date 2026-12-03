"""Select copy API credentials in memory, without logging or persisting values."""
import re
def select_copy_api_keys(keys, require_new=False):
    if not isinstance(keys, list):
        raise ValueError('copy_api_key_envelope')
    result=[]
    for kind,legacy,prefix in [('publishable','anon','sb_publishable_'),('secret','service_role','sb_secret_')]:
        candidates=[x for x in keys if x.get('type')==kind and x.get('name')=='default']
        if candidates:
            if len(candidates)!=1 or not isinstance(candidates[0].get('api_key'),str) or not re.fullmatch(re.escape(prefix)+r'[A-Za-z0-9_-]+',candidates[0]['api_key']):
                raise ValueError('copy_api_key_default_invalid')
        elif require_new:
            raise ValueError('copy_new_api_keys_required')
        else:
            candidates=[x for x in keys if x.get('name')==legacy and x.get('type') in (None,'legacy')]
            if len(candidates)!=1 or not isinstance(candidates[0].get('api_key'),str) or not candidates[0]['api_key']:
                raise ValueError('copy_api_key_missing')
        result.append(candidates[0]['api_key'])
    return tuple(result)
