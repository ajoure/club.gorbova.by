import unittest
from bepaid_test_checkout import require_test_config, provider_headers

class ConfigurationBoundary(unittest.TestCase):
    def test_historical_copy_mask_never_reaches_provider(self):
        with self.assertRaisesRegex(RuntimeError,'actual_bepaid_credentials_required_copy_mask_present'):
            require_test_config({'shop_id':'12345','secret_key':'fenced-by-gorbova-copy','test_mode':True})

    def test_missing_live_or_string_false_mode_rejected(self):
        for mode in (False,'false',None):
            with self.subTest(mode=mode), self.assertRaises(RuntimeError):
                require_test_config({'shop_id':'12345','secret_key':'synthetic-not-a-provider-key','test_mode':mode})

    def test_synthetic_config_only_with_explicit_test_flag(self):
        for mode in (True,'true'):
            c={'shop_id':'12345','secret_key':'synthetic-not-a-provider-key','test_mode':mode}
            self.assertIs(require_test_config(c),c)

    def test_get_has_no_empty_json_body_header(self):
        original={'Authorization':'synthetic','Content-Type':'application/json','Accept':'application/json'}
        self.assertNotIn('Content-Type',provider_headers(original,False))
        self.assertEqual(provider_headers(original,True),original)
        self.assertIn('Content-Type',original)

if __name__=='__main__':
    unittest.main()
