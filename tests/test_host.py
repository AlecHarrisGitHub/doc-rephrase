import inspect
import io
import json
import os
import struct
import subprocess
import sys
import tempfile
import types
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'helper'))
import doc_rephrase_host as host  # noqa: E402

host.LOG_PATH = os.path.join(tempfile.mkdtemp(), 'helper.log')  # Keep tests out of the real log.
host.FEEDBACK_PATH = os.path.join(tempfile.mkdtemp(), 'feedback.jsonl')

CONFIG = {'op_ref': 'op://Private/Anthropic API Key/credential', 'model': 'claude-opus-5-5'}
REQUEST = {'type': 'rewrite', 'context': 'TAB: Draft\nBefore awkward words after.', 'selected_tab': 'Draft',
           'tone': 'concise', 'guidance': 'Keep my voice.',
           'passages': [{'selected_text': 'awkward words', 'before': 'Before ', 'after': ' after.'}]}


def response(text, stop_reason='end_turn'):
    return types.SimpleNamespace(stop_reason=stop_reason, model='claude-opus-5-5',
                                 content=[types.SimpleNamespace(type='thinking'), types.SimpleNamespace(type='text', text=text)])


class HostTests(unittest.TestCase):
    def test_ping_reports_configuration_without_touching_1password(self):
        reply = host.handle({'type': 'ping'}, CONFIG, read_key=lambda ref: self.fail('read key on ping'))
        self.assertTrue(reply['ok'])
        self.assertTrue(reply['configured'])
        self.assertFalse(reply['key_ready'])
        self.assertTrue(host.handle({'type': 'ping'}, CONFIG, key_ready=lambda ref: True)['key_ready'])
        self.assertEqual(reply['model'], 'claude-opus-5-5')

    def test_rewrite_reads_key_per_request_and_returns_paragraphs(self):
        seen = {}
        def call(key, params):
            seen['key'], seen['params'] = key, params
            return response(json.dumps({'paragraphs': ['clear words'], 'note': 'Clearer.'}))
        reply = host.handle(REQUEST, CONFIG, read_key=lambda ref: 'sk-ant-test-' + ref[-10:], call=call)
        self.assertEqual(reply['paragraphs'], ['clear words'])
        self.assertEqual(seen['key'], 'sk-ant-test-credential')
        self.assertNotIn('sk-ant-test', json.dumps(reply))

    def test_request_shape_caches_document_and_uses_structured_output(self):
        params = host.build_params('claude-opus-5-5', host.validate_request(REQUEST))
        self.assertEqual(params['model'], 'claude-opus-5-5')
        self.assertEqual(params['fallbacks'], 'default')
        self.assertEqual(params['betas'], ['server-side-fallback-2026-07-01'])
        self.assertEqual(params['output_config']['format']['type'], 'json_schema')
        first, second = params['messages'][0]['content']
        self.assertEqual(first['cache_control'], {'type': 'ephemeral'})
        self.assertIn('Before awkward words after.', first['text'])
        self.assertEqual(json.loads(second['text'])['selected_passages'][0]['selected_text'], 'awkward words')
        self.assertIn(host.TONES['concise'], params['system'])

    def test_request_parameters_match_the_installed_sdk(self):
        import anthropic
        accepted = inspect.signature(anthropic.Anthropic(api_key='x').beta.messages.stream).parameters
        params = host.build_params('claude-opus-5-5', host.validate_request(REQUEST))
        self.assertEqual([k for k in params if k not in accepted], [])

    def test_effort_sets_output_config_and_room_to_think(self):
        low = host.build_params('claude-opus-5-5', host.validate_request(REQUEST))
        high = host.build_params('claude-opus-5-5', host.validate_request(dict(REQUEST, effort='max')))
        bogus = host.build_params('claude-opus-5-5', host.validate_request(dict(REQUEST, effort='ultra')))
        self.assertEqual((low['output_config']['effort'], high['output_config']['effort'], bogus['output_config']['effort']), ('low', 'max', 'low'))
        self.assertGreater(high['max_tokens'], low['max_tokens'])

    def test_rejects_unknown_and_oversized_requests(self):
        for message in [{'type': 'shell'}, dict(REQUEST, context='x' * 200001),
                        dict(REQUEST, passages=[{'selected_text': 'x' * 10001, 'before': '', 'after': ''}]),
                        dict(REQUEST, passages=[]), dict(REQUEST, guidance='g' * 2001)]:
            with self.assertRaises(host.UserError):
                host.handle(message, CONFIG, read_key=lambda ref: self.fail('read key'), call=lambda k, p: self.fail('called'))

    def test_parse_handles_refusal_truncation_and_wrong_counts(self):
        for r in [response('', 'refusal'), response('{"paragraphs": ["a"', 'max_tokens'), response('not json'),
                  response(json.dumps({'paragraphs': ['a', 'b'], 'note': ''})),
                  response(json.dumps({'paragraphs': ['two\nlines'], 'note': ''}))]:
            with self.assertRaises(host.UserError):
                host.parse_response(r, 1)

    def test_reads_key_with_op_and_never_echoes_it_in_errors(self):
        calls = []
        def ok(args, **kw):
            calls.append(args)
            return subprocess.CompletedProcess(args, 0, stdout='sk-ant-secret\n', stderr='')
        host.find_op = lambda: '/opt/homebrew/bin/op'
        self.assertEqual(host.read_api_key(CONFIG['op_ref'], run=ok), 'sk-ant-secret')
        self.assertEqual(calls[0], ['/opt/homebrew/bin/op', 'read', '--no-newline', CONFIG['op_ref']])
        with self.assertRaisesRegex(host.UserError, 'install.sh'):
            host.read_api_key('', run=ok)

    def test_waits_for_1password_launches_it_and_retries_transient_errors(self):
        host.find_op = lambda: '/opt/homebrew/bin/op'
        outcomes = ['[ERROR] 2026/10/29 17:04:01 could not read secret: error initializing client: connecting failed',
                    '[ERROR] 2026/10/29 17:04:03 error initializing client', None]
        sleeps, launches = [], []
        def flaky(args, **kw):
            err = outcomes.pop(0)
            return subprocess.CompletedProcess(args, 0 if err is None else 1, stdout='sk-ant-ok' if err is None else '', stderr=err or '')
        key = host.read_api_key(CONFIG['op_ref'], run=flaky, sleep=sleeps.append, launch=lambda: launches.append(1))
        self.assertEqual(key, 'sk-ant-ok')
        self.assertEqual(launches, [1])
        self.assertEqual(len(sleeps), 2)

    def test_gives_clear_errors_and_does_not_retry_permanent_ones(self):
        host.find_op = lambda: '/opt/homebrew/bin/op'
        def always(err):
            calls = []
            def run(args, **kw):
                calls.append(1)
                return subprocess.CompletedProcess(args, 1, stdout='', stderr=err)
            return run, calls
        run, calls = always('[ERROR] 2026/10/29 17:04:01 "Redwood API Key" isn\'t an item in the "Employee" vault')
        with self.assertRaisesRegex(host.UserError, 'could not find the item'):
            host.read_api_key(CONFIG['op_ref'], run=run, sleep=lambda s: None, launch=lambda: None)
        self.assertEqual(len(calls), 1)
        run, calls = always('[ERROR] 2026/10/29 17:04:01 error initializing client: timed out')
        with self.assertRaisesRegex(host.UserError, 'Could not reach the 1Password app') as caught:
            host.read_api_key(CONFIG['op_ref'], run=run, sleep=lambda s: None, launch=lambda: None)
        self.assertEqual(len(calls), 5)
        self.assertNotIn('[ERROR]', str(caught.exception))
        run, calls = always("[ERROR] 2026/10/30 12:41:26 No accounts configured for use with 1Password CLI. - Turn on the "
                            "1Password desktop app integration")
        with self.assertRaisesRegex(host.UserError, 'could not connect to the 1Password app'):
            host.read_api_key(CONFIG['op_ref'], run=run, sleep=lambda s: None, launch=lambda: None, log=lambda t: None)
        self.assertEqual(len(calls), 1)  # Not retried, and 1Password isn't opened.

    def test_runs_op_as_its_own_process_when_the_runner_is_installed(self):
        host.find_op = lambda: '/opt/homebrew/bin/op'
        calls = []
        def ok(args, **kw):
            calls.append(args)
            return subprocess.CompletedProcess(args, 0, stdout='sk-ant-x', stderr='')
        host.read_api_key(CONFIG['op_ref'], run=ok, run_as_own='/bin/echo')
        self.assertEqual(calls[0][:2], ['/bin/echo', '/opt/homebrew/bin/op'])

    def test_logs_1password_errors_but_never_the_key(self):
        host.find_op = lambda: '/opt/homebrew/bin/op'
        logged = []
        outcomes = ['[ERROR] error initializing client', None]
        def flaky(args, **kw):
            err = outcomes.pop(0)
            return subprocess.CompletedProcess(args, 0 if err is None else 1, stdout='sk-ant-hidden' if err is None else '', stderr=err or '')
        host.read_api_key(CONFIG['op_ref'], run=flaky, sleep=lambda s: None, launch=lambda: None, log=logged.append)
        self.assertEqual(len(logged), 2)
        self.assertIn('error initializing client', logged[0])
        self.assertNotIn('sk-ant-hidden', ' '.join(logged))

    def test_key_is_cached_in_memory_until_ttl_or_rejection(self):
        reads, now = [], [0.0]
        cache = host.KeyCache(lambda ref: reads.append(ref) or 'sk-ant-%d' % len(reads), clock=lambda: now[0])
        self.assertEqual(cache.get('op://a'), 'sk-ant-1')
        self.assertEqual(cache.get('op://a'), 'sk-ant-1')
        now[0] = host.KEY_TTL_SECONDS + 1
        self.assertEqual(cache.get('op://a'), 'sk-ant-2')
        self.assertTrue(cache.ready('op://a'))
        self.assertFalse(cache.ready('op://other'))
        cache.clear()
        self.assertFalse(cache.ready('op://a'))
        self.assertEqual(cache.get('op://a'), 'sk-ant-3')
        self.assertEqual(len(reads), 3)

    def test_serve_answers_many_messages_echoes_ids_and_drops_rejected_keys(self):
        def framed(*values):
            out = b''
            for v in values:
                d = json.dumps(v).encode(); out += struct.pack('<I', len(d)) + d
            return out
        reads = []
        cache = host.KeyCache(lambda ref: reads.append(ref) or 'k')
        calls = []
        def handler(message, read_key, key_ready):
            calls.append(read_key('op://x'))
            if message.get('reject'):
                raise host.KeyRejected('rejected')
            return {'ok': True}
        stdout = io.BytesIO()
        host.serve(io.BytesIO(framed({'type': 'rewrite', 'id': 'r1'}, {'type': 'rewrite', 'id': 'r2'},
                                     {'type': 'rewrite', 'id': 'r3', 'reject': True}, {'type': 'rewrite', 'id': 'r4'})),
                   stdout, cache=cache, handler=handler)
        stream, replies = io.BytesIO(stdout.getvalue()), []
        while True:
            m = host.read_message(stream)
            if m is None: break
            replies.append(m)
        self.assertEqual([r['id'] for r in replies], ['r1', 'r2', 'r3', 'r4'])
        self.assertEqual(replies[2], {'ok': False, 'error': 'rejected', 'id': 'r3'})
        self.assertEqual(len(reads), 2)  # read once, then again only after the rejection

    def test_native_messaging_framing_and_safe_failures(self):
        def framed(value):
            data = json.dumps(value).encode()
            return struct.pack('<I', len(data)) + data
        out = io.BytesIO()
        host.write_message(out, {'a': 1})
        self.assertEqual(host.read_message(io.BytesIO(out.getvalue())), {'a': 1})
        self.assertIsNone(host.read_message(io.BytesIO(b'')))
        stdin, stdout = io.BytesIO(framed({'type': 'nope'})), io.BytesIO()
        original = sys.stdin, sys.stdout
        sys.stdin, sys.stdout = types.SimpleNamespace(buffer=stdin), types.SimpleNamespace(buffer=stdout)
        try:
            host.main()
        finally:
            sys.stdin, sys.stdout = original
        reply = host.read_message(io.BytesIO(stdout.getvalue()))
        self.assertEqual(reply, {'ok': False, 'error': 'Unknown request.'})


    def test_check_returns_only_issues_that_point_at_real_text(self):
        paragraphs = ['This sentence have a eror.', 'Fine text here.']
        reply = json.dumps({'issues': [
            {'paragraph': 0, 'original': 'have', 'replacement': 'has', 'message': 'Agreement.', 'kind': 'grammar'},
            {'paragraph': 0, 'original': 'a eror', 'replacement': 'an error', 'message': 'Spelling.', 'kind': 'spelling'},
            {'paragraph': 1, 'original': 'not there', 'replacement': 'x', 'message': '', 'kind': 'grammar'},
            {'paragraph': 5, 'original': 'Fine', 'replacement': 'Good', 'message': '', 'kind': 'clarity'},
            {'paragraph': 1, 'original': 'Fine', 'replacement': 'Fine', 'message': '', 'kind': 'style'}]})
        seen = {}
        def call(key, params):
            seen.update(params, key=key)
            return response(reply)
        config = dict(CONFIG, check_model='claude-opus-5-5')
        result = host.handle({'type': 'check', 'paragraphs': paragraphs}, config=config, read_key=lambda ref, **kw: 'k', call=call)
        self.assertEqual([i['original'] for i in result['issues']], ['have', 'a eror'])
        self.assertEqual(seen['output_config']['effort'], 'low')
        self.assertEqual(seen['fallbacks'], 'default')
        self.assertIn('<paragraph number="1">', seen['messages'][0]['content'])

    def test_openai_requests_mirror_the_claude_request(self):
        req = host.validate_request(dict(REQUEST, effort='high'))
        params = host.build_params('gpt-6.3-astra', req)
        out = host.openai_request(params)
        self.assertEqual(out['model'], 'gpt-6.3-astra')
        self.assertEqual(out['instructions'], params['system'])
        self.assertEqual(out['reasoning'], {'effort': 'high'})
        self.assertEqual(out['max_output_tokens'], 32000)
        fmt = out['text']['format']
        self.assertEqual((fmt['type'], fmt['strict'], fmt['schema']), ('json_schema', True, host.SCHEMA))
        texts = [part['text'] for part in out['input'][0]['content']]
        self.assertTrue(texts[0].startswith('<document_context>'))
        self.assertNotIn('cache_control', json.dumps(out))
        check = host.openai_request(host.build_check_params('gpt-6.1-terra', ['Some text here.']))
        self.assertEqual(check['max_output_tokens'], host.OPENAI_MIN_OUTPUT)
        self.assertEqual(check['text']['format']['schema'], host.CHECK_SCHEMA)
        self.assertTrue(host.is_openai('gpt-6.1-terra'))
        self.assertFalse(host.is_openai('claude-opus-5-5'))

    def test_openai_responses_are_read_like_claude_responses(self):
        ns = types.SimpleNamespace
        def resp(status='completed', reason=None, part='output_text'):
            return ns(status=status, model='gpt-6.3-astra', output_text='{"paragraphs": ["Better."], "note": "n"}',
                      incomplete_details=ns(reason=reason) if reason else None,
                      output=[ns(type='reasoning'), ns(type='message', content=[ns(type=part)])])
        ok = host.from_openai(resp())
        self.assertEqual(host.parse_response(ok, 1), {'paragraphs': ['Better.'], 'note': 'n'})
        self.assertEqual(host.from_openai(resp('incomplete', 'max_output_tokens')).stop_reason, 'max_tokens')
        self.assertEqual(host.from_openai(resp(part='refusal')).stop_reason, 'refusal')
        with self.assertRaisesRegex(host.UserError, 'declined'):
            host.parse_response(host.from_openai(resp('incomplete', 'content_filter')), 1)

    def test_reads_the_key_from_the_keychain_for_people_without_1password(self):
        calls = []
        def run(args, **kw):
            calls.append(args)
            return subprocess.CompletedProcess(args, 0, stdout='sk-ant-kc\n', stderr='')
        self.assertEqual(host.read_api_key('keychain:Doc Rephrase Anthropic API key', run=run), 'sk-ant-kc')
        self.assertEqual(calls[0], ['/usr/bin/security', 'find-generic-password', '-s', 'Doc Rephrase Anthropic API key', '-w'])
        missing = lambda args, **kw: subprocess.CompletedProcess(args, 44, stdout='', stderr='not found')
        with self.assertRaisesRegex(host.UserError, 'install.sh'):
            host.read_api_key('keychain:X', run=missing)
        ping = host.handle({'type': 'ping'}, config=dict(CONFIG, op_ref='keychain:X', check_model='m'))
        self.assertTrue(ping['configured'])
        self.assertEqual(ping['key_source'], 'Keychain')

    def test_check_drops_added_end_punctuation_because_the_paragraph_may_continue_on_the_next_page(self):
        paragraphs = ['Train a model and then evaluate it without any changes', 'One more sentence with a eror here']
        reply = json.dumps({'issues': [
            {'paragraph': 0, 'original': 'without any changes', 'replacement': 'without any changes.', 'message': 'Period.', 'kind': 'punctuation'},
            {'paragraph': 1, 'original': 'a eror here', 'replacement': 'an error here', 'message': 'Spelling.', 'kind': 'spelling'}]})
        self.assertEqual([i['original'] for i in host.parse_check(response(reply), paragraphs)], ['a eror here'])
        self.assertIn('suggested edits', host.CHECK_SYSTEM)

    def test_unanswered_1password_prompt_is_not_retried_and_live_checks_wait(self):
        host.find_op = lambda: '/opt/homebrew/bin/op'
        calls = []
        def run(args, **kw):
            calls.append(1)
            return subprocess.CompletedProcess(args, 1, stdout='', stderr='[ERROR] error initializing client: authorization timeout')
        read = lambda ref: host.read_api_key(ref, run=run, sleep=lambda s: None, launch=lambda: None, log=lambda t: None)
        now = [0.0]
        cache = host.KeyCache(read, clock=lambda: now[0])
        with self.assertRaisesRegex(host.UserError, 'approve the 1Password prompt'):
            cache.get(CONFIG['op_ref'])
        self.assertEqual(len(calls), 1)  # No second prompt.
        with self.assertRaisesRegex(host.UserError, 'Waiting for 1Password'):
            cache.get(CONFIG['op_ref'], quiet=True)
        self.assertEqual(len(calls), 1)  # Live checks don't prompt again soon after a failure...
        with self.assertRaises(host.UserError):
            cache.get(CONFIG['op_ref'])
        self.assertEqual(len(calls), 2)  # ...but a rewrite the user asked for does.
        now[0] = host.QUIET_RETRY_SECONDS + 1
        with self.assertRaises(host.UserError):
            cache.get(CONFIG['op_ref'], quiet=True)
        self.assertEqual(len(calls), 3)

    def test_check_model_is_configurable_and_haiku_skips_fallbacks(self):
        params = host.build_check_params('claude-haiku-5-5', ['Some text to check.'])
        self.assertEqual(params['model'], 'claude-haiku-5-5')
        self.assertNotIn('fallbacks', params)
        self.assertNotIn('betas', params)

    def test_check_rejects_bad_input_and_ignores_refusals(self):
        for bad in ([], ['x' * 5000], [''], ['a'] * 41, 'text'):
            with self.assertRaises(host.UserError):
                host.validate_check({'paragraphs': bad})
        self.assertEqual(host.parse_check(response('{}', stop_reason='refusal'), ['a']), [])


class FeedbackTests(unittest.TestCase):
    def test_ignored_suggestion_is_saved_locally_without_the_key(self):
        def no_key(*a, **k):
            raise AssertionError('feedback must not need the API key')
        config = {'model': 'claude-opus-5-5', 'check_model': 'claude-opus-5-5', 'op_ref': 'op://v/i/f'}
        reply = host.handle({'type': 'feedback', 'paragraph': 'Their going.', 'original': 'Their', 'replacement': 'They\'re',
                             'kind': 'grammar', 'message': 'Wrong word.', 'note': ' It was a name. '}, config=config, read_key=no_key)
        self.assertEqual(reply, {'ok': True})
        with open(host.FEEDBACK_PATH, encoding='utf-8') as f:
            entry = json.loads(f.readlines()[-1])
        self.assertEqual(entry['note'], 'It was a name.')
        self.assertEqual(entry['replacement'], "They're")
        self.assertEqual(entry['check_model'], 'claude-opus-5-5')

    def test_bad_feedback_is_rejected(self):
        config = {'model': 'm', 'check_model': 'm', 'op_ref': 'op://v/i/f'}
        with self.assertRaises(host.UserError):
            host.handle({'type': 'feedback', 'paragraph': 5}, config=config)


if __name__ == '__main__':
    unittest.main()
