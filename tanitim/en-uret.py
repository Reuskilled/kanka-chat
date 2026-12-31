#!/usr/bin/env python3
# ilk-mesaj.html (Türkçe) → ilk-mesaj-en.html. Yazılar ve ekranlar değişir, zamanlama aynı kalır (müzik ortak). Türkçesini değiştirince yeniden çalıştır.
s = open('ilk-mesaj.html', encoding='utf-8').read()
def r(a, b):
    global s
    assert a in s, a
    s = s.replace(a, b)
r('lang="tr"', 'lang="en"'); r('k/yb27/d/', 'k/yb27/en/'); r('k/yb27/profil.jpg', 'k/yb27/en/profil.jpg')
r('font-size:122px;letter-spacing:-5px">Bu rozet dünyada', 'font-size:112px;letter-spacing:-5px">This badge goes to')
r('font-size:266px;letter-spacing:-14px">1 kişide', 'font-size:236px;letter-spacing:-12px">1 person'); r('>olacak.<', '>on Earth.<')
r('>Almak için<', '>All it takes is<'); r('font-size:158px;letter-spacing:-8px">1 mesaj yeter', 'font-size:176px;letter-spacing:-9px">1 message'); r('>Saat 23:59<', ">It's 23:59<")
r('<b>1.</b>', '<b>1st</b>'); r('font-size:150px;letter-spacing:-7px">Yılın<', 'font-size:138px;letter-spacing:-7px">First Message<'); r('font-size:190px;letter-spacing:-10px">İlk Mesajı', 'font-size:176px;letter-spacing:-9px">of the Year')
r('font-size:50px">Gece 00:00\'da Kanka HQ\'da ilk yazan alır', 'font-size:46px">First in Kanka HQ at 00:00 Turkey time'); r('Bir tane var, bir daha yok', 'Only one. Never again.')
r('Kaçırdın mı?', 'Missed it?'); r('6 hediye<', '6 gifts<'); r('font-size:180px;letter-spacing:-9px">daha var', 'font-size:160px;letter-spacing:-8px">still waiting')
r('2027 <span class="l">rozeti', '2027 <span class="l">badge'); r('<b class="l">23:45</b> ile <b class="l">00:30</b> arası<br>Kanka\'da olan herkese', 'Be on Kanka between<br><b class="l">23:45</b> and <b class="l">00:30</b> Turkey time')
r('2 kat <span class="a">XP', 'Double <span class="a">XP'); r('1 Ocak, bütün gün', 'January 1, all day')
r('Profiline<br><span class="l">havai fişek', '<span class="l">Fireworks</span><br><span>on your profile'); r('font-size:136px;letter-spacing:-6px;line-height:1.04', 'font-size:126px;letter-spacing:-6px;line-height:1.08'); r("1 Ocak'ta giren herkese", 'Just log in on January 1')
r('3 gün <span style="color:#c9a2ff">Spark', 'Free <span style="color:#c9a2ff">Spark'); r('Herkese ücretsiz. 1, 2, 3 Ocak', '3 days for everyone, January 1 to 3')
r('<i>Kankanı getir', '<i>Bring a friend'); r('Davetinle gelen Seviye 5 olunca', 'When they reach Level 5'); r('2027 <span class="a">çerçevesi', '2027 <span class="a">frame'); r("4 Ocak'a kadar bir kez gir, senin", "Log in once by January 4, it's yours")
r('>Bu gece<', '>Tonight<'); r('tabular-nums">23:45</div></div>', 'tabular-nums">23:45</div><div class="c s sh" style="top:1112px">Turkey time (20:45 UTC)</div></div>'); r('(t<FIN?1190:1400)', '(t<FIN?1230:1400)'); r('(t<FIN?1376:1580)', '(t<FIN?1412:1580)')
r('İlk mesajı<', 'Who will<'); r('kim atacak?', 'type first?'); r('Kanka Chat: ücretsiz sohbet uygulaması', 'Kanka Chat: free chat app, English beta')
r("TX='mutlu yıllar kankalar'", "TX='happy new year kankas',GN=[9.1,17.6,26.9,36.2,44.3,48.5,57.6,66.1,79.4,83.6,91.8,100.2,108.7,114.4,118.5,126.5,134.9,144,152,160.4,168.1]")
i = s.index('const w=n?55+7+'); j = s.index(':0;', i); s = s[:i] + 'const w=n?62+GN[n-1]' + s[j:]
i = s.index('MY=[['); j = s.index(']];', i); s = s[:i] + 'MY=[[584,51],[516,52],[449,52],[381,52],[314,52]];' + s[j + 3:]
r('t<DR+1.1){', 't<DR+1.6){')
open('ilk-mesaj-en.html', 'w', encoding='utf-8').write(s)
