import React, { useState, useMemo } from "react";
import Papa from "papaparse";
import {
  LineChart, Line, XAxis, YAxis, Tooltip, Legend, CartesianGrid, ResponsiveContainer,
  BarChart, Bar, PieChart, Pie, Cell, AreaChart, Area
} from "recharts";
import { format, parse, isWithinInterval, startOfDay, endOfDay, isValid } from "date-fns";

/* ---------------- Helpers ---------------- */

function toNumber(v) {
  if (!v) return 0;
  const s = String(v).replace(/[₹$,"]/g, "").trim();
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
}

function parseShopifyDate(dateStr) {
    if (!dateStr) return null;
    // Handle "2025-12-17 17:42:34 +0530" format
    try {
        const d = new Date(dateStr);
        if (isValid(d)) return d;
        // Fallback: Remove timezone if browser fails
        const clean = dateStr.slice(0, 19).replace(" ", "T");
        const d2 = new Date(clean);
        if (isValid(d2)) return d2;
    } catch (e) { return null; }
    return null;
}

function parseAnyDate(row) {
  if (row["Date"]) { // Google Time Series
    try {
      const cleanStr = row["Date"].replace(/['"]/g, '').trim();
      const d = parse(cleanStr, "EEE, d MMM yyyy", new Date());
      if (isValid(d)) return d;
    } catch (e) {}
  }
  if (row["Reporting starts"]) { // Meta
    const d = new Date(row["Reporting starts"]);
    if (isValid(d)) return d;
  }
  if (row["Campaign Executed Date"]) { // BIK
    const cleanStr = row["Campaign Executed Date"].split(" at")[0]; 
    const d = new Date(cleanStr);
    if (isValid(d)) return d;
  }
  if (row["Day"]) { // Google Report
    const d = new Date(row["Day"]);
    if (isValid(d)) return d;
  }
  return null;
}

function getOrderDetails(noteRaw) {
  const text = String(noteRaw || "").toLowerCase();
  let source = "organic";
  let campaign = "Direct / None";

  if (text.includes("omnisend") || text.includes("utm_source=omnisend") || text.includes("email")) source = "omnisend";
  else if (text.includes("whatsapp") || text.includes("bik") || text.includes("wa.me")) source = "bik";
  else if (text.includes("facebook") || text.includes("instagram") || text.includes("fbclid")) source = "meta";
  else if (text.includes("google") || text.includes("gclid") || text.includes("pmax")) source = "google";

  const lines = text.split('\n');
  lines.forEach(line => {
    if(line.includes(' _campaign')) campaign = line.split(':')[1]?.trim() || campaign;
  });

  return { source, campaign, fullNote: text };
}

/* ---------------- Main Component ---------------- */
export default function App() {
  const [shopifyOrders, setShopifyOrders] = useState([]);
  const [googleAdsData, setGoogleAdsData] = useState([]);
  const [metaAdsData, setMetaAdsData] = useState([]);
  const [bikData, setBikData] = useState([]); 
  const [omnisendData, setOmnisendData] = useState([]); 
  
  const [activeTab, setActiveTab] = useState("upload"); 
  
  // Filters
  const [startDateFilter, setStartDateFilter] = useState("");
  const [endDateFilter, setEndDateFilter] = useState("");
  const [sourceFilter, setSourceFilter] = useState("all"); 
  const [customerTypeFilter, setCustomerTypeFilter] = useState("all"); 
  const [productSearch, setProductSearch] = useState(""); // NEW: Search Bar

  // UI States
  const [visibleRows, setVisibleRows] = useState(50);
  const [selectedOrder, setSelectedOrder] = useState(null); 
  const [selectedProduct, setSelectedProduct] = useState(null);

  /* ---------- Handlers ---------- */
  const handleUpload = (setter, type) => (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    Papa.parse(file, {
      header: true,
      skipEmptyLines: true,
      complete: (res) => {
          if (type === "shopify") {
              // Basic Validation
              if (!res.data[0]?.["Name"] && !res.data[0]?.["Lineitem name"]) {
                  alert("⚠️ Wrong File! Please upload Shopify Orders Export (must have 'Name' and 'Lineitem name' columns).");
                  return;
              }
          }
          setter(res.data || []);
      },
    });
  };

  /* ---------- Process Logic ---------- */
  const processedOrders = useMemo(() => {
    if (!shopifyOrders.length) return [];
    const map = new Map();
    const customerOrderCounts = {}; 

    // Sort: Oldest first to identify New vs Returning correctly
    const sortedRows = [...shopifyOrders].sort((a,b) => {
        const da = parseShopifyDate(a["Created at"]);
        const db = parseShopifyDate(b["Created at"]);
        return (da || 0) - (db || 0);
    });

    sortedRows.forEach((row) => {
      const email = row["Email"] || row["Billing Name"] || "unknown";
      if (!customerOrderCounts[email]) customerOrderCounts[email] = 0;
      
      const name = row["Name"];
      if (!name) return;
      
      if (!map.has(name)) {
        customerOrderCounts[email]++;
        const isReturning = customerOrderCounts[email] > 1;

        const subtotal = toNumber(row["Subtotal"] || row["Total"] || 0); 
        const createdAt = parseShopifyDate(row["Created at"]);
        
        let { source, campaign, fullNote } = getOrderDetails(row["Note Attributes"]);
        
        // Retention Logic
        if (isReturning) {
          source = "organic";
          campaign = "Retention (Repeat Customer)";
        }
        
        map.set(name, {
          name,
          createdAt,
          dateStr: createdAt && isValid(createdAt) ? format(createdAt, "yyyy-MM-dd") : null,
          netSale: subtotal - toNumber(row["Discount Amount"] || 0),
          customer: row["Billing Name"] || row["Email"] || "Guest",
          city: row["Billing City"] || "Unknown",
          source,
          campaign,
          fullNote,
          isReturning, 
          items: [] 
        });
      }
      
      // Add Line Item (Check Quantity Parsing)
      if (row["Lineitem name"]) {
        const qty = toNumber(row["Lineitem quantity"]);
        if (qty > 0) {
            map.get(name).items.push({
              name: row["Lineitem name"],
              qty: qty,
              price: toNumber(row["Lineitem price"])
            });
        }
      }
    });
    // Return newest first
    return Array.from(map.values()).sort((a,b) => (b.createdAt || 0) - (a.createdAt || 0));
  }, [shopifyOrders]);

  /* ---------- Filter Logic ---------- */
  const dateRange = useMemo(() => {
    if (!startDateFilter || !endDateFilter) return null;
    return { start: startOfDay(new Date(startDateFilter)), end: endOfDay(new Date(endDateFilter)) };
  }, [startDateFilter, endDateFilter]);

  const filteredOrders = useMemo(() => {
    let data = processedOrders;
    if (dateRange) data = data.filter(o => o.createdAt && isWithinInterval(o.createdAt, dateRange));
    if (sourceFilter !== "all") data = data.filter(o => o.source === sourceFilter);
    if (customerTypeFilter !== "all") {
      const wantReturning = customerTypeFilter === "returning";
      data = data.filter(o => o.isReturning === wantReturning);
    }
    return data;
  }, [processedOrders, dateRange, sourceFilter, customerTypeFilter]);

  /* ---------- Analytics ---------- */
  const analytics = useMemo(() => {
    const stats = {
      totalRevenue: 0,
      totalOrders: filteredOrders.length,
      totalUnits: 0, // NEW Metric
      newRevenue: 0,
      returningRevenue: 0,
      sourceBreakdown: { meta: 0, google: 0, organic: 0, omnisend: 0, bik: 0 },
      campaigns: {},
      cities: {},
    };

    filteredOrders.forEach(o => {
      stats.totalRevenue += o.netSale;
      o.items.forEach(i => stats.totalUnits += i.qty); // Count Units

      if (o.isReturning) stats.returningRevenue += o.netSale;
      else stats.newRevenue += o.netSale;

      if (stats.sourceBreakdown[o.source] !== undefined) stats.sourceBreakdown[o.source] += o.netSale;
      else stats.sourceBreakdown.organic += o.netSale;

      const camp = o.campaign || "Direct";
      if (!stats.campaigns[camp]) stats.campaigns[camp] = 0;
      stats.campaigns[camp] += o.netSale;

      const city = o.city || "Unknown";
      if (!stats.cities[city]) stats.cities[city] = 0;
      stats.cities[city] += o.netSale;
    });

    const topCampaigns = Object.entries(stats.campaigns).map(([name, val]) => ({ name, val })).sort((a,b) => b.val - a.val).slice(0, 10);
    const topCities = Object.entries(stats.cities).map(([name, val]) => ({ name, val })).sort((a,b) => b.val - a.val).slice(0, 10);

    return { ...stats, topCampaigns, topCities };
  }, [filteredOrders]);

  /* ---------- Product Stats Logic ---------- */
  const productStats = useMemo(() => {
    const stats = {};
    filteredOrders.forEach(order => {
      order.items.forEach(item => {
        const pName = item.name;
        // Filter by search term if exists
        if (productSearch && !pName.toLowerCase().includes(productSearch.toLowerCase())) return;

        if (!stats[pName]) {
          stats[pName] = { 
            name: pName, 
            qty: 0, 
            revenue: 0, 
            sources: { meta: 0, google: 0, organic: 0, bik: 0, omnisend: 0 } 
          };
        }
        stats[pName].qty += item.qty;
        const lineRevenue = item.price * item.qty;
        stats[pName].revenue += lineRevenue;
        
        const src = order.source || "organic";
        if (stats[pName].sources[src] !== undefined) stats[pName].sources[src] += lineRevenue;
        else stats[pName].sources.organic += lineRevenue;
      });
    });
    return Object.values(stats).sort((a, b) => b.revenue - a.revenue);
  }, [filteredOrders, productSearch]);

  /* ---------- Spend Aggregation ---------- */
  const chartData = useMemo(() => {
    const map = new Map();
    filteredOrders.forEach(o => {
      if(!o.dateStr) return;
      if (!map.has(o.dateStr)) map.set(o.dateStr, { date: o.dateStr, revenue: 0, spend: 0 });
      map.get(o.dateStr).revenue += o.netSale;
    });

    const addSpend = (data, keys) => {
        data.forEach(row => {
            const d = parseAnyDate(row);
            if (!d || (dateRange && !isWithinInterval(d, dateRange))) return;
            const dateStr = format(d, "yyyy-MM-dd");
            if (!map.has(dateStr)) map.set(dateStr, { date: dateStr, revenue: 0, spend: 0 });
            let cost = 0;
            keys.forEach(k => { if(row[k]) cost = toNumber(row[k]) });
            map.get(dateStr).spend += cost;
        });
    };
    addSpend(googleAdsData, ["Cost", "Spend"]);
    addSpend(metaAdsData, ["Amount spent (INR)", "Amount spent"]);
    addSpend(bikData, ["Indicative cost", "Cost"]);
    addSpend(omnisendData, ["Cost", "Spend", "Campaign cost"]);
    
    return Array.from(map.values()).sort((a, b) => a.date.localeCompare(b.date));
  }, [filteredOrders, googleAdsData, metaAdsData, bikData, omnisendData, dateRange]);

  const totalSpend = chartData.reduce((acc, d) => acc + d.spend, 0);

  return (
    <div style={{ background: "#0f172a", color: "#f8fafc", minHeight: "100vh", fontFamily: "sans-serif", paddingBottom: 50 }}>
      
      {/* Navbar */}
      <div style={{ borderBottom: "1px solid #334155", padding: "16px 32px", display: "flex", justifyContent: "space-between", alignItems: "center", background: "#1e293b" }}>
        <h2 style={{ margin: 0 }}>🚀 Pro Analytics</h2>
        <div style={{ display: "flex", gap: 10 }}>
          <button onClick={() => setActiveTab("upload")} style={btnStyle(activeTab === "upload")}>Upload</button>
          <button onClick={() => setActiveTab("dashboard")} style={btnStyle(activeTab === "dashboard")}>Dashboard</button>
          <button onClick={() => setActiveTab("products")} style={btnStyle(activeTab === "products")}>📦 Products</button>
        </div>
      </div>

      <div style={{ padding: 32, maxWidth: 1400, margin: "0 auto" }}>
        
        {/* Upload View */}
        {activeTab === "upload" && (
          <div style={{ maxWidth: 600, margin: "40px auto", display: "grid", gap: 16 }}>
            <h2 style={{textAlign: "center"}}>Upload Files</h2>
            <UploadRow label="1. Shopify Orders (Required)" fn={handleUpload(setShopifyOrders, "shopify")} color="#22c55e" />
            
            {/* Health Check */}
            {shopifyOrders.length > 0 && (
                <div style={{background: "#0f172a", padding: 12, borderRadius: 8, fontSize: 13, border: "1px solid #334155"}}>
                    ✅ Loaded {shopifyOrders.length} rows.<br/>
                    📅 Date Range: {processedOrders[processedOrders.length-1]?.dateStr} to {processedOrders[0]?.dateStr}
                </div>
            )}
            
            <UploadRow label="2. Google Ads (Time Series)" fn={handleUpload(setGoogleAdsData)} color="#f59e0b" />
            <UploadRow label="3. Meta Ads" fn={handleUpload(setMetaAdsData)} color="#3b82f6" />
            <UploadRow label="4. Omnisend (Email)" fn={handleUpload(setOmnisendData)} color="#8b5cf6" />
            <UploadRow label="5. Bik (WhatsApp)" fn={handleUpload(setBikData)} color="#ec4899" />
            
            {shopifyOrders.length > 0 && <button onClick={()=>setActiveTab("dashboard")} style={{padding: 15, background: "#3b82f6", color: "white", border: "none", borderRadius: 8, marginTop: 20, cursor: "pointer"}}>Go to Dashboard</button>}
          </div>
        )}

        {/* Global Filters */}
        {activeTab !== "upload" && (
            <div style={{ background: "#1e293b", padding: 20, borderRadius: 12, marginBottom: 24 }}>
               <div style={{ display: "flex", gap: 20, flexWrap: "wrap", alignItems: "end" }}>
                  <InputDate label="Start Date" val={startDateFilter} set={setStartDateFilter} />
                  <InputDate label="End Date" val={endDateFilter} set={setEndDateFilter} />
                  <div>
                    <div style={{fontSize: 12, color: "#94a3b8", marginBottom: 4}}>Source</div>
                    <select value={sourceFilter} onChange={(e) => setSourceFilter(e.target.value)} style={selectStyle}>
                        <option value="all">All Sources</option>
                        <option value="organic">Organic (Includes Retention)</option>
                        <option value="meta">Meta (FB/IG)</option>
                        <option value="google">Google</option>
                        <option value="omnisend">Email</option>
                        <option value="bik">WhatsApp</option>
                    </select>
                  </div>
                  <button onClick={()=>{setStartDateFilter(""); setEndDateFilter(""); setSourceFilter("all"); setCustomerTypeFilter("all"); setProductSearch("");}} style={{padding: "8px 16px", background: "#334155", color: "white", border: "none", borderRadius: 4, cursor: "pointer", height: 38}}>Reset</button>
               </div>
            </div>
        )}

        {/* Dashboard View */}
        {activeTab === "dashboard" && (
          <>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 20, marginBottom: 30 }}>
              <Card title="Revenue (Filtered)" value={`₹${analytics.totalRevenue.toLocaleString()}`} color="#22c55e" />
              <Card title="Total Units Sold" value={analytics.totalUnits.toLocaleString()} color="#f59e0b" sub="Check this to verify data!" />
              <Card title="Avg Order Value" value={`₹${analytics.totalOrders > 0 ? (analytics.totalRevenue/analytics.totalOrders).toFixed(0) : 0}`} color="#8b5cf6" />
              <Card title="ROAS (Global)" value={totalSpend > 0 ? (analytics.totalRevenue/totalSpend).toFixed(2)+"x" : "N/A"} color="#3b82f6" />
            </div>

            {/* Main Chart */}
            <div style={{ background: "#1e293b", padding: 20, borderRadius: 12, height: 350, marginBottom: 30 }}>
               <h4 style={{marginTop: 0}}>Revenue vs Spend Trend</h4>
               <ResponsiveContainer width="100%" height="100%">
                 <AreaChart data={chartData}>
                   <CartesianGrid strokeDasharray="3 3" stroke="#334155" />
                   <XAxis dataKey="date" stroke="#94a3b8" />
                   <YAxis stroke="#94a3b8" />
                   <Tooltip contentStyle={{background: "#0f172a", border: "1px solid #334155"}} />
                   <Legend />
                   <Area type="monotone" dataKey="revenue" stroke="#22c55e" fill="#22c55e" fillOpacity={0.3} name="Revenue" />
                   <Area type="monotone" dataKey="spend" stroke="#ef4444" fill="#ef4444" fillOpacity={0.3} name="Ad Spend" />
                 </AreaChart>
               </ResponsiveContainer>
            </div>

            {/* Top Stats */}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 20, marginBottom: 30 }}>
                <div style={{ background: "#1e293b", padding: 20, borderRadius: 12, height: 300 }}>
                    <h4 style={{marginTop: 0}}>🏆 Top Campaigns</h4>
                    <div style={{overflowY: "auto", height: 240}}>
                        {analytics.topCampaigns.map((c, i) => (
                            <div key={i} style={{display: "flex", justifyContent: "space-between", marginBottom: 10, borderBottom: "1px solid #334155", paddingBottom: 5}}>
                                <div style={{fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "70%"}} title={c.name}>{i+1}. {c.name}</div>
                                <div style={{fontWeight: "bold", color: "#22c55e"}}>₹{c.val.toLocaleString()}</div>
                            </div>
                        ))}
                    </div>
                </div>
                <div style={{ background: "#1e293b", padding: 20, borderRadius: 12, height: 300 }}>
                     <h4 style={{marginTop: 0}}>Sales by Source</h4>
                     <div style={{height: 240}}>
                        <ResponsiveContainer>
                            <BarChart data={[
                                {name: "Meta", val: analytics.sourceBreakdown.meta},
                                {name: "Google", val: analytics.sourceBreakdown.google},
                                {name: "Email", val: analytics.sourceBreakdown.omnisend},
                                {name: "WA", val: analytics.sourceBreakdown.bik},
                                {name: "Org", val: analytics.sourceBreakdown.organic},
                            ]}>
                                <XAxis dataKey="name" stroke="#94a3b8" />
                                <Tooltip cursor={{fill: 'transparent'}} contentStyle={{background: "#0f172a"}} />
                                <Bar dataKey="val" fill="#3b82f6">
                                    <Cell fill="#22c55e" /> <Cell fill="#3b82f6" /> <Cell fill="#8b5cf6" /> <Cell fill="#ec4899" /> <Cell fill="#f97316" />
                                </Bar>
                            </BarChart>
                        </ResponsiveContainer>
                     </div>
                 </div>
            </div>
            
            {/* Orders List */}
            <h3 style={{ borderBottom: "1px solid #334155", paddingBottom: 10 }}>🛒 Order List</h3>
            <div style={{ background: "#1e293b", borderRadius: 12, overflow: "hidden" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", color: "#e2e8f0" }}>
                <thead style={{ background: "#0f172a", textAlign: "left" }}>
                  <tr><th style={{ padding: 12 }}>Order</th><th style={{ padding: 12 }}>Date</th><th style={{ padding: 12 }}>Customer</th><th style={{ padding: 12 }}>Source</th><th style={{ padding: 12 }}>Amount</th></tr>
                </thead>
                <tbody>
                  {filteredOrders.slice(0, visibleRows).map((o, i) => (
                    <tr key={i} onClick={() => setSelectedOrder(o)} style={{ borderBottom: "1px solid #334155", cursor: "pointer" }}>
                      <td style={{ padding: 12, fontWeight: "bold" }}>{o.name}</td>
                      <td style={{ padding: 12, color: "#94a3b8" }}>{o.dateStr}</td>
                      <td style={{ padding: 12 }}>{o.customer}</td>
                      <td style={{ padding: 12 }}><SourceBadge source={o.source} /></td>
                      <td style={{ padding: 12, fontWeight: "bold" }}>₹{o.netSale.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {visibleRows < filteredOrders.length && (
                 <div style={{padding: 20, textAlign: "center", borderTop: "1px solid #334155"}}>
                    <button onClick={() => setVisibleRows(prev => prev + 100)} style={{background: "#334155", color: "white", padding: "10px 30px", borderRadius: 6, cursor: "pointer"}}>Show More</button>
                 </div>
              )}
            </div>
          </>
        )}

        {/* --- PRODUCTS TAB --- */}
        {activeTab === "products" && (
          <div>
            <div style={{marginBottom: 20, display: "flex", justifyContent: "space-between", alignItems: "center"}}>
                <div>
                    <h3 style={{margin: 0}}>📦 Top Products</h3>
                    <p style={{color: "#94a3b8", fontSize: 13}}>Search "Boozy" to check actual quantities.</p>
                </div>
                <input 
                    type="text" 
                    placeholder="Search Product..." 
                    value={productSearch}
                    onChange={(e) => setProductSearch(e.target.value)}
                    style={{padding: 10, borderRadius: 8, border: "1px solid #334155", background: "#0f172a", color: "white", width: 300}}
                />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))", gap: 16 }}>
                {productStats.map((p, i) => (
                    <div key={i} onClick={() => setSelectedProduct(p)} style={{ background: "#1e293b", padding: 20, borderRadius: 12, cursor: "pointer", border: "1px solid #334155" }}>
                        <div style={{fontWeight: "bold", marginBottom: 8, height: 40, overflow: "hidden"}}>{p.name}</div>
                        <div style={{display: "flex", justifyContent: "space-between", alignItems: "end"}}>
                            <div style={{color: "#22c55e", fontWeight: "bold", fontSize: 18}}>₹{p.revenue.toLocaleString()}</div>
                            <div style={{color: "#94a3b8", fontWeight: "bold"}}>{p.qty} units</div>
                        </div>
                        <div style={{marginTop: 12, display: "flex", gap: 4}}>
                             <div style={{height: 4, flex: p.sources.meta, background: "#22c55e"}}></div>
                             <div style={{height: 4, flex: p.sources.google, background: "#3b82f6"}}></div>
                             <div style={{height: 4, flex: p.sources.organic, background: "#f97316"}}></div>
                        </div>
                    </div>
                ))}
            </div>
            {productStats.length === 0 && <div style={{textAlign: "center", padding: 40, color: "#64748b"}}>No products found matching "{productSearch}"</div>}
          </div>
        )}

        {/* Modals for Order/Product details (same as before) */}
        {selectedOrder && (
          <Modal onClose={() => setSelectedOrder(null)} title={`Order ${selectedOrder.name}`}>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16, marginBottom: 20 }}>
                <div>
                   <div style={{color: "#94a3b8", fontSize: 12}}>Customer</div>
                   <div style={{fontWeight: "bold"}}>{selectedOrder.customer}</div>
                   <div style={{fontSize: 13}}>{selectedOrder.city}</div>
                   <div style={{marginTop: 5, fontSize: 12, color: selectedOrder.isReturning ? "#f59e0b" : "#22c55e"}}>{selectedOrder.isReturning ? "Returning Customer" : "New Customer"}</div>
                </div>
                <div>
                   <div style={{color: "#94a3b8", fontSize: 12}}>Source</div>
                   <div style={{marginTop: 4}}><SourceBadge source={selectedOrder.source} /></div>
                   <div style={{fontSize: 12, color: "#94a3b8", marginTop: 4}}>Campaign: {selectedOrder.campaign}</div>
                </div>
              </div>
              <h4 style={{borderBottom: "1px solid #334155", paddingBottom: 8}}>Items</h4>
              {selectedOrder.items.map((item, idx) => (
                  <div key={idx} style={{display: "flex", justifyContent: "space-between", padding: "8px 0", borderBottom: "1px solid #334155"}}>
                    <span>{item.qty}x {item.name}</span>
                    <span>₹{toNumber(item.price)}</span>
                  </div>
              ))}
              <div style={{marginTop: 20, textAlign: "right", fontSize: 18, fontWeight: "bold", color: "#22c55e"}}>Total: ₹{selectedOrder.netSale}</div>
          </Modal>
        )}

        {selectedProduct && (
            <Modal onClose={() => setSelectedProduct(null)} title="Product Performance">
                <h3 style={{marginTop: 0, color: "#3b82f6"}}>{selectedProduct.name}</h3>
                <div style={{height: 250, margin: "20px 0"}}>
                    <ResponsiveContainer>
                      <BarChart data={[
                          { name: "Meta", val: selectedProduct.sources.meta },
                          { name: "Google", val: selectedProduct.sources.google },
                          { name: "Organic", val: selectedProduct.sources.organic },
                          { name: "Email", val: selectedProduct.sources.omnisend },
                          { name: "WA", val: selectedProduct.sources.bik },
                      ]}>
                        <XAxis dataKey="name" stroke="#94a3b8" />
                        <Tooltip contentStyle={{background: "#0f172a"}} />
                        <Bar dataKey="val" fill="#8884d8">
                            <Cell fill="#22c55e" /> <Cell fill="#3b82f6" /> <Cell fill="#f97316" /> <Cell fill="#8b5cf6" /> <Cell fill="#ec4899" />
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>
                </div>
                <div style={{textAlign: "center", fontSize: 20, fontWeight: "bold"}}>Total Revenue: ₹{selectedProduct.revenue.toLocaleString()}</div>
                <div style={{textAlign: "center", fontSize: 16, color: "#94a3b8"}}>Total Units: {selectedProduct.qty}</div>
            </Modal>
        )}

      </div>
    </div>
  );
}

/* --- Components --- */
function Modal({ onClose, title, children }) {
    return (
        <div style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, background: "rgba(0,0,0,0.8)", display: "flex", justifyContent: "center", alignItems: "center", zIndex: 999 }} onClick={onClose}>
            <div style={{ background: "#1e293b", width: 600, maxWidth: "90%", borderRadius: 12, padding: 24, position: "relative", border: "1px solid #334155" }} onClick={e => e.stopPropagation()}>
                <button onClick={onClose} style={{ position: "absolute", top: 15, right: 15, background: "none", border: "none", color: "white", fontSize: 20, cursor: "pointer" }}>✕</button>
                <h2 style={{ marginTop: 0, borderBottom: "1px solid #334155", paddingBottom: 10 }}>{title}</h2>
                {children}
            </div>
        </div>
    );
}

function UploadRow({ label, fn, color }) {
  return (
    <div style={{ background: "#1e293b", padding: 20, borderRadius: 12, display: "flex", justifyContent: "space-between", alignItems: "center", borderLeft: `5px solid ${color}` }}>
      <strong>{label}</strong>
      <input type="file" accept=".csv" onChange={fn} style={{ color: "#cbd5e1" }} />
    </div>
  );
}

function Card({ title, value, color, sub }) {
  return (
    <div style={{ background: "#1e293b", padding: 20, borderRadius: 12, borderTop: `4px solid ${color}` }}>
      <div style={{ color: "#94a3b8", fontSize: 12 }}>{title}</div>
      <div style={{ fontSize: 24, fontWeight: "bold" }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: "#64748b", marginTop: 5 }}>{sub}</div>}
    </div>
  );
}

function SourceBadge({ source }) {
  const colors = { meta: "#22c55e", google: "#3b82f6", bik: "#ec4899", omnisend: "#8b5cf6", organic: "#f97316" };
  return (
    <span style={{ background: colors[source] || "#64748b", padding: "4px 8px", borderRadius: 4, fontSize: 11, fontWeight: "bold", color: "white", textTransform: "uppercase" }}>
      {source}
    </span>
  );
}

function InputDate({ label, val, set }) {
  return (
    <div>
      <div style={{fontSize: 12, color: "#94a3b8", marginBottom: 4}}>{label}</div>
      <input type="date" value={val} onChange={e=>set(e.target.value)} style={{background: "#0f172a", border: "1px solid #334155", color: "white", padding: 8, borderRadius: 4}} />
    </div>
  );
}

const selectStyle = {
    background: "#0f172a", border: "1px solid #334155", color: "white", padding: 8, borderRadius: 4, minWidth: 150
};

function btnStyle(active) {
  return {
    background: active ? "#3b82f6" : "transparent",
    color: active ? "white" : "#94a3b8",
    border: "none",
    padding: "8px 16px",
    borderRadius: 6,
    cursor: "pointer",
    fontWeight: "bold"
  };
}