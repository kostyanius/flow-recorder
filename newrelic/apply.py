#!/usr/bin/env python3
"""Sets up New Relic for flow-recorder through NerdGraph (run by .github/workflows/newrelic.yml):
the dashboard from dashboard.json (created, or updated when one of the same name exists), the alert policy
"flow-recorder" with the conditions below (created or updated by name), and - when New Relic already has a
workflow sending to Discord (the gex-levels alerts) - a workflow "flow-recorder -> Discord" to the same channel.
Run again after any change: nothing is duplicated.

env NR_USER_KEY (a User key, NRAK-...), NR_ACCOUNT_ID (default 8614199), NR_REGION (EU / US, default EU)
"""
import json, os, sys, urllib.request

KEY = os.environ.get('NR_USER_KEY', '').strip()
ACC = int(os.environ.get('NR_ACCOUNT_ID') or 8614199)
URL = 'https://api.eu.newrelic.com/graphql' if os.environ.get('NR_REGION', 'EU').upper() == 'EU' else 'https://api.newrelic.com/graphql'
HERE = os.path.dirname(os.path.abspath(__file__))
POLICY = 'flow-recorder'

# name, NRQL, (critical operator, value, duration s), warning or None, window s, lost-signal s or None
CONDITIONS = [
    ('Rows read near the free day limit', 'SELECT latest(dayReadPct) FROM FlowRecorderUsage', ('ABOVE', 85, 300), ('ABOVE', 60, 300), 300, None),
    ('Rows written near the free day limit', 'SELECT latest(dayWritePct) FROM FlowRecorderUsage', ('ABOVE', 85, 300), ('ABOVE', 60, 300), 300, None),
    ('A query reads a lot (full table scan)', "SELECT sum(rowsRead) FROM FlowRecorderQuery FACET q", ('ABOVE', 50000, 300), None, 300, None),
    ('The recorder stopped reporting', 'SELECT count(*) FROM FlowRecorderUsage', ('BELOW', 1, 900), None, 300, 900),
    ('Spicytrade live flow stopped in the US session', 'SELECT latest(ok) FROM FlowRecorderSpicy WHERE session = 1 AND signedIn = 1', ('BELOW', 1, 600), None, 300, None),
    ('At this pace the free rows run out before 00:00 UTC', 'SELECT latest(readEndPct) FROM FlowRecorderUsage', ('ABOVE', 100, 900), ('ABOVE', 80, 900), 300, None),
    ('History refused to save the day budget (above 70 %)', 'SELECT latest(dayReadPct) FROM FlowRecorderUsage', ('ABOVE', 70, 300), None, 300, None),
    # the database: the recorder keeps it at 4 GB itself (the oldest Hyperliquid days go); above that the cleanup no
    # longer keeps up, and at 5 GB (the Free plan, per account) Cloudflare takes no more writes
    ('Database past 4.3 GB of the 5 GB free storage', 'SELECT latest(dbMB) FROM FlowRecorderUsage', ('ABOVE', 4700, 900), ('ABOVE', 4300, 900), 300, None),
]


def gql(query, variables=None):
    req = urllib.request.Request(URL, data=json.dumps({'query': query, 'variables': variables or {}}).encode(),
                                 headers={'Content-Type': 'application/json', 'API-Key': KEY})
    with urllib.request.urlopen(req, timeout=60) as r:
        j = json.load(r)
    if j.get('errors'):
        raise SystemExit('NerdGraph: ' + json.dumps(j['errors'])[:800])
    return j['data']


def dashboard():
    d = json.load(open(os.path.join(HERE, 'dashboard.json')))
    found = gql('query($q: String!) { actor { entitySearch(query: $q) { results { entities { guid name } } } } }',
                {'q': f"type = 'DASHBOARD' AND accountId = {ACC} AND name IN ('{d['name']}', 'flow-recorder: Cloudflare limits')"})
    ents = found['actor']['entitySearch']['results']['entities']
    ents = [e for e in ents if ' / ' not in e['name']]   # the dashboard, not its pages
    if ents:
        r = gql('mutation($g: EntityGuid!, $d: DashboardInput!) { dashboardUpdate(guid: $g, dashboard: $d) { errors { description } } }', {'g': ents[0]['guid'], 'd': d})
        err = r['dashboardUpdate']['errors']; print('dashboard updated' if not err else err)
    else:
        r = gql('mutation($a: Int!, $d: DashboardInput!) { dashboardCreate(accountId: $a, dashboard: $d) { errors { description } entityResult { guid } } }', {'a': ACC, 'd': d})
        err = r['dashboardCreate']['errors']; print('dashboard created' if not err else err)
    if err:
        sys.exit(1)


def policy_id():
    r = gql('query($a: Int!) { actor { account(id: $a) { alerts { policiesSearch(searchCriteria: {name: "%s"}) { policies { id name } } } } } }' % POLICY, {'a': ACC})
    pol = [p for p in r['actor']['account']['alerts']['policiesSearch']['policies'] if p['name'] == POLICY]
    if pol:
        return pol[0]['id'], False
    r = gql('mutation($a: Int!) { alertsPolicyCreate(accountId: $a, policy: {name: "%s", incidentPreference: PER_CONDITION}) { id } }' % POLICY, {'a': ACC})
    print('alert policy created')
    return r['alertsPolicyCreate']['id'], True


def conditions(pid):
    r = gql('query($a: Int!, $p: ID!) { actor { account(id: $a) { alerts { nrqlConditionsSearch(searchCriteria: {policyId: $p}) { nrqlConditions { id name } } } } } }', {'a': ACC, 'p': pid})
    have = {c['name']: c['id'] for c in r['actor']['account']['alerts']['nrqlConditionsSearch']['nrqlConditions']}
    for name, q, crit, warn, window, lost in CONDITIONS:
        terms = [{'priority': 'CRITICAL', 'operator': crit[0], 'threshold': crit[1], 'thresholdDuration': crit[2], 'thresholdOccurrences': 'AT_LEAST_ONCE' if crit[0] == 'ABOVE' else 'ALL'}]
        if warn:
            terms.append({'priority': 'WARNING', 'operator': warn[0], 'threshold': warn[1], 'thresholdDuration': warn[2], 'thresholdOccurrences': 'AT_LEAST_ONCE'})
        c = {'name': name, 'enabled': True, 'nrql': {'query': q}, 'terms': terms,
             'signal': {'aggregationWindow': window, 'aggregationMethod': 'EVENT_TIMER', 'aggregationTimer': 60},
             'violationTimeLimitSeconds': 86400}
        if lost:
            c['expiration'] = {'expirationDuration': lost, 'openViolationOnExpiration': True, 'closeViolationsOnExpiration': False}
        if name in have:
            gql('mutation($a: Int!, $i: ID!, $c: AlertsNrqlConditionUpdateStaticInput!) { alertsNrqlConditionStaticUpdate(accountId: $a, id: $i, condition: $c) { id } }', {'a': ACC, 'i': have[name], 'c': c})
            print('condition updated:', name)
        else:
            gql('mutation($a: Int!, $p: ID!, $c: AlertsNrqlConditionStaticInput!) { alertsNrqlConditionStaticCreate(accountId: $a, policyId: $p, condition: $c) { id } }', {'a': ACC, 'p': pid, 'c': c})
            print('condition created:', name)


def workflow(pid):
    r = gql('query($a: Int!) { actor { account(id: $a) { aiWorkflows { workflows { entities { id name destinationConfigurations { channelId type name } issuesFilter { predicates { attribute values } } } } } } } }', {'a': ACC})
    wfs = r['actor']['account']['aiWorkflows']['workflows']['entities']
    mine = [w for w in wfs if w['name'] == 'flow-recorder -> Discord']
    if mine:
        print('workflow already there'); return
    ch = next((d['channelId'] for w in wfs for d in w['destinationConfigurations'] if 'discord' in (w['name'] + ' ' + (d.get('name') or '')).lower() or d['type'] == 'WEBHOOK'), None)
    if not ch:
        print('no Discord / webhook workflow found: add the "flow-recorder" policy to your Discord workflow in New Relic by hand'); return
    gql('''mutation($a: Int!, $w: AiWorkflowsCreateWorkflowInput!) { aiWorkflowsCreateWorkflow(accountId: $a, createWorkflowData: $w) { errors { description } } }''',
        {'a': ACC, 'w': {'name': 'flow-recorder -> Discord', 'workflowEnabled': True, 'destinationsEnabled': True, 'mutingRulesHandling': 'NOTIFY_ALL_ISSUES',
                         'destinationConfigurations': [{'channelId': ch}],
                         'issuesFilter': {'name': 'flow-recorder', 'type': 'FILTER', 'predicates': [{'attribute': 'labels.policyIds', 'operator': 'EXACTLY_MATCHES', 'values': [str(pid)]}]}}})
    print('workflow created: flow-recorder -> Discord')


if __name__ == '__main__':
    if not KEY:
        raise SystemExit('NR_USER_KEY is not set (repo secret): New Relic -> your name -> API keys -> Create a key -> User')
    dashboard()
    pid, new = policy_id()
    conditions(pid)
    # the Discord workflow only with a new policy: the search for an existing one by name missed it and a second
    # workflow was made on the next run (two messages for each alert)
    if new:
        workflow(pid)
    else:
        print('workflow: kept as it is (made with the policy)')
