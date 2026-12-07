#!/usr/bin/env python3
"""Run real HTTP smoke checks; --download explicitly writes one NAS audio file."""
import argparse
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path


def request(base, route, payload=None, timeout=35):
    data = None if payload is None else json.dumps(payload).encode()
    req = urllib.request.Request(base.rstrip('/') + route, data=data,
                                 headers={'Content-Type': 'application/json', 'Accept': 'application/json'})
    with urllib.request.urlopen(req, timeout=timeout) as response:
        return json.load(response)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('base_url')
    parser.add_argument('--download', action='store_true', help='Queue one real song to the configured NAS directory')
    parser.add_argument('--output', help='Write the real verification result as JSON')
    args = parser.parse_args()
    report = {'baseUrl': args.base_url, 'checkedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'checks': {}}
    ok = True
    try:
        health = request(args.base_url, '/api/health')
        assert health.get('status') == 'ok', health
        report['checks']['health'] = health
        sources = request(args.base_url, '/api/sources')
        assert {'all', 'netease', 'joox'} <= {s['value'] for s in sources['sources']}, sources
        report['checks']['sources'] = sources
        found = {}
        for source in ['netease', 'joox', 'all']:
            query = urllib.parse.urlencode({'types': 'search', 'source': source, 'name': '周杰伦', 'count': 5, 'pages': 1})
            songs = request(args.base_url, '/proxy?' + query)
            assert isinstance(songs, list) and songs, {'source': source, 'result': songs}
            assert all(s.get('source') in {'netease', 'joox'} for s in songs), songs
            found[source] = songs
            report['checks']['search_' + source] = {'count': len(songs), 'first': songs[0]}
        try:
            query = urllib.parse.urlencode({'types': 'search', 'source': 'kuwo', 'name': 'test'})
            request(args.base_url, '/proxy?' + query)
            raise AssertionError('Unsupported source unexpectedly succeeded')
        except urllib.error.HTTPError as error:
            assert error.code == 400, error.code
            report['checks']['unsupportedSource'] = {'httpStatus': error.code}
        jobs = request(args.base_url, '/api/downloads')
        assert isinstance(jobs.get('jobs'), list), jobs
        report['checks']['downloads'] = {'count': len(jobs['jobs']), 'directory': jobs.get('directory')}
        if args.download:
            selected = found['joox'][0]
            queued = request(args.base_url, '/api/downloads', {'songs': [selected], 'quality': '320'})
            assert queued.get('jobs'), queued
            job_id = queued['jobs'][0]['id']
            deadline = time.monotonic() + 240
            while time.monotonic() < deadline:
                data = request(args.base_url, '/api/downloads')
                job = next((j for j in data['jobs'] if j['id'] == job_id), None)
                assert job, {'missingJob': job_id}
                print(json.dumps({'job': job_id, 'status': job['status'], 'progress': job.get('progress')}, ensure_ascii=False), flush=True)
                if job['status'] in {'completed', 'failed'}:
                    report['checks']['realDownload'] = job
                    assert job['status'] == 'completed', job
                    assert job.get('bytes', 0) > 10000 and len(job.get('sha256', '')) == 64, job
                    break
                time.sleep(3)
            else:
                raise TimeoutError('NAS job did not finish within 240 seconds')
    except Exception as error:
        ok = False
        report['error'] = str(error)
    report['passed'] = ok
    if args.output:
        destination = Path(args.output)
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
