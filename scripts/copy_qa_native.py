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

def cleanup_test_consent_sql(uid,email,nonce):
    """Only explicitly tagged fictional consent fixtures from this owned cohort."""
    import re,uuid
    uid=str(uuid.UUID(uid))
    if not re.fullmatch('[a-f0-9]{32}',nonce) or email not in {
        'copy-http-qa-'+nonce+'-1@example.invalid','copy-http-qa-'+nonce+'-2@example.invalid'}:
        raise ValueError('reserved_consent_fixture_scope_required')
    # All interpolated values are UUID/exact reserved email/hex nonce, not SQL.
    return ("DELETE FROM public.consent_logs WHERE user_id='"+uid+"'::uuid AND email='"+email+
        "' AND source='copy_qa_fixture_NOT_LEGAL_ACCEPTANCE' AND meta->>'test_only'='true'"
        " AND meta->>'not_legal_acceptance'='true' AND meta->>'copy_qa_run'='"+nonce+"' RETURNING id")
