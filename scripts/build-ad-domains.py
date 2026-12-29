"""Reproduce the *data* subset of EasyList for the packaged browser extension.

Input is a checkout of easylist/easylist at REV, not a live subscription.
No scriptlets, redirects, HTML or expressions from any list are executed.
Redistribute this separate derived dataset under CC BY-SA 3.0.
"""
import argparse
from pathlib import Path
import re

REV = '4c68e527bd86a59c16234a42c19a05516aabf9e9'
source = 'https://github.com/easylist/easylist/tree/' + REV
pattern = re.compile(r'\|\|((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63})\^(?:\$(?:third-party|3p))?', re.I)
pieces = {
    'easylist': ['easylist_adservers','easylist_thirdparty','easylist_specific_block','easylist_allowlist'],
    'easylist_adult': ['adult_adservers','adult_specific_block','adult_thirdparty','adult_allowlist'],
    'easyprivacy': ['easyprivacy_' + name for name in (
        'trackingservers','trackingservers_admiral','trackingservers_general','trackingservers_international',
        'trackingservers_mining','trackingservers_notifications','trackingservers_thirdparty',
        'specific','specific_international','thirdparty','thirdparty_international','allowlist','allowlist_international')],
}
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('checkout',type=Path)
parser.add_argument('output',type=Path)
args=parser.parse_args()
hosts=set()
# If a domain has site- or path-specific exceptions, err on the side of keeping it.
keep={'sponsor.ajay.app','youtube.com','rutube.ru','vk.com','vkvideo.ru','googlevideo.com',
      'vkuser.net','userapi.com','phncdn.com','googleapis.com','ytimg.com','github.com','githubusercontent.com'}
for folder,names in pieces.items():
    for name in names:
        for line in (args.checkout/folder/(name+'.txt')).read_text('utf-8-sig').splitlines():
            if line.startswith('@@'):
                match=re.match(r'@@(?:\|\||\|?https?://)([a-z0-9.-]+)',line,re.I)
                if match:
                    keep.add(match[1].lower().rstrip('.'))
            elif match:=pattern.fullmatch(line):
                domain=match[1].lower()
                if len(domain)<=253 and not domain.rsplit('.',1)[1].isdigit():
                    hosts.add(domain)
def parents(host):
    while '.' in host:
        yield host
        host=host.split('.',1)[1]
excluded={p for item in keep for p in parents(item)}
hosts.difference_update(excluded)
hosts={h for h in hosts if all(p not in hosts for p in list(parents(h))[1:])}
assert 30000<len(hosts)<100000 and not (keep & hosts)
with args.output.open('w',encoding='utf-8',newline='\n') as out:
    print('! EasyList and EasyPrivacy contributors. CC BY-SA 3.0.',file=out)
    print('! https://creativecommons.org/licenses/by-sa/3.0/ | https://easylist.to/pages/licence.html',file=out)
    print('! '+source,file=out)
    print('! HrenOvium: third-party domain subset, reduced and deduplicated. See scripts/build-ad-domains.py.',file=out)
    for host in sorted(hosts):
        print(host,file=out)
print(len(hosts),'third-party domains from',source)
