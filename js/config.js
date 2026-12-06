// PUBLIC configuration only. Supabase anon/publishable key is designed for browser use
// when Row Level Security is enabled. NEVER paste a Supabase service_role/secret key here.
window.FEEDSENSE_CONFIG = {
  supabaseUrl: "https://vcjfmememzazwnbzuquh.supabase.co",
  supabaseAnonKey: "sb_publishable_M56FAqXWzCqhcmNPv3FJEA_JyEAcHwd",
  mqttUrl: "wss://i5f6dd16.ala.asia-southeast1.emqxsl.com:8084/mqtt",
  deviceId: "device01",
  topics: {
    status: "feedsense/device01/status",
    cmd: "feedsense/device01/cmd",
    events: "feedsense/device01/events",
  },
};
